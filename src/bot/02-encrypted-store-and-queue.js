function createEncryptedStore(options = {}) {
  const encryptionKey = parseEncryptionKey(options.encryptionKey);
  const dataDir = path.resolve(options.dataDir || path.join(__dirname, 'data'));
  const filePath = path.join(dataDir, 'telegram-bot-store.enc');
  const backupPath = filePath + '.bak';
  const pendingPath = filePath + '.pending';
  const primaryMarkerPath = filePath + '.supabase-primary';
  const importMarkerPath = filePath + '.supabase-import';
  const fsApi = options.fs || fs;
  let state = null;
  let recoveredFromBackup = false;
  const storageDriver = String(options.storageDriver || process.env.STORAGE_DRIVER || 'local').trim().toLowerCase();
  if (!['local', 'supabase'].includes(storageDriver)) throw new Error('STORAGE_DRIVER must be either local or supabase.');
  const remotePrimaryValue = options.remotePrimary !== undefined
    ? options.remotePrimary === true
    : String(process.env.SUPABASE_REMOTE_PRIMARY || '').trim().toLowerCase() === 'true';
  if (remotePrimaryValue && storageDriver !== 'supabase') {
    throw new Error('SUPABASE_REMOTE_PRIMARY requires STORAGE_DRIVER=supabase.');
  }
  const supabaseUrl = String(options.supabaseUrl || process.env.SUPABASE_URL || '').trim().replace(/\/+$/, '');
  const supabaseProjectHash = supabaseUrl
    ? crypto.createHash('sha256').update(supabaseUrl).digest('hex')
    : '';
  const remoteStorage = storageDriver === 'supabase' ? createSupabaseRelationalStorage({
    url: options.supabaseUrl || process.env.SUPABASE_URL,
    serviceRoleKey: options.supabaseServiceRoleKey || process.env.SUPABASE_SERVICE_ROLE_KEY,
    encryptionKey: options.encryptionKey,
    fetchImpl: options.storageFetchImpl,
    apiBaseUrl: options.apiBaseUrl,
    defaultModel: options.defaultModel
  }) : null;
  let remoteInitialized = false;
  let remotePrimaryReady = false;
  let pendingJournal = null;
  let remoteInitPromise = null;
  const userProxyCache = new WeakMap();
  const allowEmptyBootstrap = options.allowEmptyBootstrap === true ||
    String(process.env.SUPABASE_ALLOW_EMPTY_BOOTSTRAP || '').trim().toLowerCase() === 'true';
  let remoteFlushPromise = null;
  const dirtyUserIds = new Set();
  let queueDirty = false;
  let globalDirty = false;
  let lastQueueFingerprint = '';
  let lastGlobalFingerprint = '';
  let suppressRemoteTracking = false;

  function queueFingerprint(current) {
    return JSON.stringify([current.queue, current.processedUpdateIds, current.deadLetterUpdates]);
  }

  function globalFingerprint(current) {
    return JSON.stringify([current.promocodes, current.adminLogs]);
  }

  function hasLocalData(current) {
    return Object.keys(current.users || {}).length > 0 ||
      (current.queue || []).length > 0 ||
      (current.processedUpdateIds || []).length > 0 ||
      (current.deadLetterUpdates || []).length > 0 ||
      Object.keys(current.promocodes || {}).length > 0 ||
      (current.adminLogs || []).length > 0;
  }

  function cloneJson(value) {
    return JSON.parse(JSON.stringify(value));
  }

  function syncDirectory(directory) {
    try {
      const dirFd = fsApi.openSync(directory, 'r');
      try { fsApi.fsyncSync(dirFd); } finally { fsApi.closeSync(dirFd); }
    } catch {}
  }

  function atomicWriteText(targetPath, content) {
    fsApi.mkdirSync(path.dirname(targetPath), { recursive: true, mode: 0o700 });
    try { fsApi.chmodSync(path.dirname(targetPath), 0o700); } catch {}
    const tempPath = targetPath + '.' + process.pid + '.' + crypto.randomBytes(6).toString('hex') + '.tmp';
    try {
      fsApi.writeFileSync(tempPath, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      const fileFd = fsApi.openSync(tempPath, 'r');
      try { fsApi.fsyncSync(fileFd); } finally { fsApi.closeSync(fileFd); }
      fsApi.renameSync(tempPath, targetPath);
      try { fsApi.chmodSync(targetPath, 0o600); } catch {}
      syncDirectory(path.dirname(targetPath));
    } finally {
      try { if (fsApi.existsSync(tempPath)) fsApi.unlinkSync(tempPath); } catch {}
    }
  }

  function writeEncryptedJsonFile(targetPath, value) {
    if (!encryptionKey) throw new Error('Encrypted storage is not configured.');
    const plain = Buffer.from(JSON.stringify(value), 'utf8');
    if (plain.length > MAX_STORED_BYTES) throw new Error('The pending Supabase journal exceeds the supported size.');
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', encryptionKey, iv);
    const encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);
    const packed = JSON.stringify({
      version: 1,
      iv: iv.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
      data: encrypted.toString('base64')
    });
    if (Buffer.byteLength(packed, 'utf8') > MAX_STORED_BYTES * 2) {
      throw new Error('The encrypted Supabase journal exceeds the supported size.');
    }
    atomicWriteText(targetPath, packed);
  }

  function readEncryptedJsonFile(sourcePath, label) {
    if (!encryptionKey) throw new Error('Encrypted storage is not configured.');
    const packedText = fsApi.readFileSync(sourcePath, 'utf8');
    if (Buffer.byteLength(packedText, 'utf8') > MAX_STORED_BYTES * 2) throw new Error(label + ' exceeds the supported size.');
    const packed = JSON.parse(packedText);
    if (!packed || packed.version !== 1 || !packed.iv || !packed.tag || !packed.data) {
      throw new Error(label + ' has an invalid encrypted format.');
    }
    const decipher = crypto.createDecipheriv('aes-256-gcm', encryptionKey, Buffer.from(packed.iv, 'base64'));
    decipher.setAuthTag(Buffer.from(packed.tag, 'base64'));
    const plain = Buffer.concat([
      decipher.update(Buffer.from(packed.data, 'base64')),
      decipher.final()
    ]).toString('utf8');
    return JSON.parse(plain);
  }

  function readRemotePrimaryMarker() {
    if (!fsApi.existsSync(primaryMarkerPath)) return null;
    const marker = readEncryptedJsonFile(primaryMarkerPath, 'Supabase primary marker');
    if (!marker || marker.version !== 1 || marker.driver !== 'supabase' ||
        !supabaseProjectHash || marker.projectHash !== supabaseProjectHash) {
      throw new Error('The Supabase primary marker is invalid or belongs to another project. Startup was stopped.');
    }
    return marker;
  }

  function writeRemotePrimaryMarker() {
    writeEncryptedJsonFile(primaryMarkerPath, {
      version: 1,
      driver: 'supabase',
      projectHash: supabaseProjectHash,
      initializedAt: Date.now()
    });
  }


  function readRemoteImportMarker() {
    if (!fsApi.existsSync(importMarkerPath)) return null;
    const marker = readEncryptedJsonFile(importMarkerPath, 'Supabase import marker');
    if (!marker || marker.version !== 1 || marker.driver !== 'supabase' ||
        marker.phase !== 'importing' || typeof marker.projectHash !== 'string' ||
        !marker.projectHash || (supabaseProjectHash && marker.projectHash !== supabaseProjectHash)) {
      throw new Error('The Supabase import marker is invalid or belongs to another project. Startup was stopped.');
    }
    return marker;
  }

  function writeRemoteImportMarker() {
    writeEncryptedJsonFile(importMarkerPath, {
      version: 1,
      driver: 'supabase',
      phase: 'importing',
      projectHash: supabaseProjectHash,
      startedAt: Date.now()
    });
  }

  function removeRemoteImportMarker() {
    try {
      if (fsApi.existsSync(importMarkerPath)) fsApi.unlinkSync(importMarkerPath);
    } catch (error) {
      if (!error || error.code !== 'ENOENT') throw error;
    }
    syncDirectory(dataDir);
  }

  function emptyPendingJournal() {
    return { version: 1, generation: 0, users: {}, queue: null, global: null };
  }

  function validatePendingJournal(journal) {
    if (!journal || journal.version !== 1 || !Number.isSafeInteger(journal.generation) ||
        journal.generation < 0 || !journal.users || typeof journal.users !== 'object' ||
        Array.isArray(journal.users) ||
        (journal.queue !== null && (!journal.queue || typeof journal.queue !== 'object' ||
          !Array.isArray(journal.queue.queue) || !Array.isArray(journal.queue.processedUpdateIds) ||
          !Array.isArray(journal.queue.deadLetterUpdates))) ||
        (journal.global !== null && (!journal.global || typeof journal.global !== 'object' ||
          !journal.global.promocodes || typeof journal.global.promocodes !== 'object' ||
          Array.isArray(journal.global.promocodes) || !Array.isArray(journal.global.adminLogs)))) {
      throw new Error('The encrypted Supabase pending journal is invalid. Startup was stopped to avoid data loss.');
    }
    return journal;
  }

  function readPendingJournal() {
    if (!fsApi.existsSync(pendingPath)) return null;
    return validatePendingJournal(readEncryptedJsonFile(pendingPath, 'Supabase pending journal'));
  }

  function hasPendingJournalWork(journal) {
    return !!journal && (
      Object.keys(journal.users || {}).length > 0 ||
      journal.queue !== null ||
      journal.global !== null
    );
  }

  function removePendingJournal() {
    try {
      if (fsApi.existsSync(pendingPath)) fsApi.unlinkSync(pendingPath);
    } catch (error) {
      if (!error || error.code !== 'ENOENT') throw error;
    }
    syncDirectory(dataDir);
  }

  function persistPendingChanges(current) {
    if (!(dirtyUserIds.size > 0 || queueDirty || globalDirty)) return;
    const next = pendingJournal ? cloneJson(pendingJournal) : emptyPendingJournal();
    for (const id of dirtyUserIds) {
      const user = current.users && current.users[id];
      if (user) next.users[id] = cloneJson(user);
    }
    if (queueDirty) {
      next.queue = {
        queue: cloneJson(current.queue || []),
        processedUpdateIds: cloneJson(current.processedUpdateIds || []),
        deadLetterUpdates: cloneJson(current.deadLetterUpdates || [])
      };
    }
    if (globalDirty) {
      next.global = {
        promocodes: cloneJson(current.promocodes || {}),
        adminLogs: cloneJson(current.adminLogs || [])
      };
    }
    next.generation += 1;
    writeEncryptedJsonFile(pendingPath, next);
    pendingJournal = next;
    dirtyUserIds.clear();
    queueDirty = false;
    globalDirty = false;
  }

  function applyPendingJournal(current, journal) {
    if (!journal) return current;
    for (const [id, user] of Object.entries(journal.users || {})) current.users[id] = cloneJson(user);
    if (journal.queue) {
      current.queue = cloneJson(journal.queue.queue);
      current.processedUpdateIds = cloneJson(journal.queue.processedUpdateIds);
      current.deadLetterUpdates = cloneJson(journal.queue.deadLetterUpdates);
    }
    if (journal.global) {
      current.promocodes = cloneJson(journal.global.promocodes);
      current.adminLogs = cloneJson(journal.global.adminLogs);
    }
    return current;
  }

  async function activateRemotePrimary() {
    if (!remotePrimaryValue || remotePrimaryReady) return;
    const verifiedSnapshot = await remoteStorage.fetchSnapshot();
    if (!remoteStorage.hasData(verifiedSnapshot)) {
      throw new Error('Supabase is still empty after migration. Remote-primary mode requires a verified non-empty database; local storage remains canonical.');
    }
    writeRemotePrimaryMarker();
    remotePrimaryReady = true;
    removeRemoteImportMarker();
  }

  async function flushRemotePrimary() {
    if (!remotePrimaryReady) throw new Error('Supabase remote-primary storage has not been initialized.');
    if (remoteFlushPromise) return remoteFlushPromise;
    remoteFlushPromise = (async () => {
      while (true) {
        // A nested user mutation can be tracked while an earlier RPC is in flight.
        // Persist those dirty objects before deciding that the journal is drained.
        persistPendingChanges(load());
        if (!hasPendingJournalWork(pendingJournal)) break;
        const batch = cloneJson(pendingJournal);
        if (batch.global) await remoteStorage.syncGlobal(batch.global);
        for (const [userId, user] of Object.entries(batch.users || {})) {
          await remoteStorage.syncUser(userId, user);
        }
        if (batch.queue) await remoteStorage.syncQueue(batch.queue);
        if (pendingJournal && pendingJournal.generation === batch.generation) {
          removePendingJournal();
          pendingJournal = null;
        }
      }
      const current = load();
      current.storageMeta = {
        driver: 'supabase',
        version: 1,
        pendingRemoteSync: false,
        lastRemoteSyncAt: Date.now()
      };
      return true;
    })().finally(() => { remoteFlushPromise = null; });
    return remoteFlushPromise;
  }


  function decodeStoreFile(sourcePath) {
    const packedText = fsApi.readFileSync(sourcePath, 'utf8');
    if (Buffer.byteLength(packedText, 'utf8') > MAX_STORED_BYTES * 2) {
      throw new Error('Encrypted storage exceeds the supported size.');
    }
    const packed = JSON.parse(packedText);
    if (!packed || packed.version !== 1 || !packed.iv || !packed.tag || !packed.data) {
      throw new Error('Encrypted storage has an invalid format.');
    }
    const decipher = crypto.createDecipheriv(
      'aes-256-gcm',
      encryptionKey,
      Buffer.from(packed.iv, 'base64')
    );
    decipher.setAuthTag(Buffer.from(packed.tag, 'base64'));
    const plain = Buffer.concat([
      decipher.update(Buffer.from(packed.data, 'base64')),
      decipher.final()
    ]).toString('utf8');
    const decoded = JSON.parse(plain);
    if (!decoded || decoded.version !== 1 || !decoded.users || typeof decoded.users !== 'object') {
      throw new Error('Encrypted storage has an invalid payload.');
    }
    if (!Array.isArray(decoded.queue)) decoded.queue = [];
    if (!Array.isArray(decoded.processedUpdateIds)) decoded.processedUpdateIds = [];
    if (!Array.isArray(decoded.deadLetterUpdates)) decoded.deadLetterUpdates = [];
    if (!decoded.promocodes || typeof decoded.promocodes !== 'object' || Array.isArray(decoded.promocodes)) decoded.promocodes = {};
    if (!Array.isArray(decoded.adminLogs)) decoded.adminLogs = [];
    return decoded;
  }

  function load() {
    if (state) return state;
    if (!encryptionKey) throw new Error('Encrypted storage is not configured.');
    if (fsApi.existsSync(filePath)) {
      try {
        state = decodeStoreFile(filePath);
      } catch (primaryError) {
        if (!fsApi.existsSync(backupPath)) throw primaryError;
        state = decodeStoreFile(backupPath);
        recoveredFromBackup = true;
      }
      return state;
    }
    if (fsApi.existsSync(backupPath)) {
      state = decodeStoreFile(backupPath);
      recoveredFromBackup = true;
      return state;
    }
    state = {
      version: 1,
      users: {},
      queue: [],
      processedUpdateIds: [],
      deadLetterUpdates: [],
      promocodes: {},
      adminLogs: []
    };
    return state;
  }


  function trackRemoteChanges(current) {
    if (!remoteStorage || !remoteInitialized || suppressRemoteTracking) return;
    const nextQueueFingerprint = queueFingerprint(current);
    const nextGlobalFingerprint = globalFingerprint(current);
    if (nextQueueFingerprint !== lastQueueFingerprint) {
      queueDirty = true;
      lastQueueFingerprint = nextQueueFingerprint;
    }
    if (nextGlobalFingerprint !== lastGlobalFingerprint) {
      globalDirty = true;
      lastGlobalFingerprint = nextGlobalFingerprint;
    }
  }

  function save() {
    const current = load();
    if (remoteStorage && remoteInitialized && !suppressRemoteTracking) {
      current.storageMeta = {
        driver: 'supabase',
        version: 1,
        pendingRemoteSync: true,
        lastRemoteSyncAt: Number(current.storageMeta && current.storageMeta.lastRemoteSyncAt) || 0
      };
    }
    if (remotePrimaryReady && !suppressRemoteTracking) {
      trackRemoteChanges(current);
      persistPendingChanges(current);
      return true;
    }
    const plain = Buffer.from(JSON.stringify(current), 'utf8');
    if (plain.length > MAX_STORED_BYTES) throw new Error('Encrypted storage is full.');

    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', encryptionKey, iv);
    const encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);
    const packed = JSON.stringify({
      version: 1,
      iv: iv.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
      data: encrypted.toString('base64')
    });

    fsApi.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    try { fsApi.chmodSync(dataDir, 0o700); } catch {}
    if (!recoveredFromBackup && fsApi.existsSync(filePath)) {
      fsApi.copyFileSync(filePath, backupPath);
      try { fsApi.chmodSync(backupPath, 0o600); } catch {}
    }

    const tempPath = filePath + '.' + process.pid + '.' + crypto.randomBytes(6).toString('hex') + '.tmp';
    try {
      fsApi.writeFileSync(tempPath, packed, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      const fileFd = fsApi.openSync(tempPath, 'r');
      try { fsApi.fsyncSync(fileFd); } finally { fsApi.closeSync(fileFd); }
      fsApi.renameSync(tempPath, filePath);
      try { fsApi.chmodSync(filePath, 0o600); } catch {}
      try {
        const dirFd = fsApi.openSync(dataDir, 'r');
        try { fsApi.fsyncSync(dirFd); } finally { fsApi.closeSync(dirFd); }
      } catch {}
      recoveredFromBackup = false;
    } finally {
      try { if (fsApi.existsSync(tempPath)) fsApi.unlinkSync(tempPath); } catch {}
    }

    trackRemoteChanges(current);
    return true;
  }

  function saveLocalOnly() {
    if (remotePrimaryReady) return true;
    suppressRemoteTracking = true;
    try { save(); } finally { suppressRemoteTracking = false; }
    return true;
  }

  async function initializeStorage() {
    if (!remoteStorage) {
      if (readRemotePrimaryMarker()) {
        throw new Error('Supabase is marked as the primary store. Configure STORAGE_DRIVER=supabase and SUPABASE_REMOTE_PRIMARY=true.');
      }
      if (readRemoteImportMarker()) {
        throw new Error('A partial Supabase import is in progress. Local-only fallback is blocked; configure Supabase to resume safely.');
      }
      return load();
    }
    if (remoteInitialized) return load();
    if (remoteInitPromise) return remoteInitPromise;

    remoteInitPromise = (async () => {
      const primaryMarker = readRemotePrimaryMarker();
      const importMarker = readRemoteImportMarker();
      if (primaryMarker && !remotePrimaryValue) {
        throw new Error('Supabase is marked as the primary store. Set SUPABASE_REMOTE_PRIMARY=true; local fallback is blocked.');
      }

      if (primaryMarker) {
        const remoteSnapshot = await remoteStorage.fetchSnapshot();
        if (!remoteStorage.hasData(remoteSnapshot)) {
          throw new Error('Supabase primary marker exists but the database is empty. Refusing to restore stale local data.');
        }
        state = remoteStorage.fromSnapshot(remoteSnapshot);
        state.storageMeta = {
          driver: 'supabase',
          version: 1,
          pendingRemoteSync: false,
          lastRemoteSyncAt: Date.now()
        };
        remoteInitialized = true;
        remotePrimaryReady = true;
        pendingJournal = readPendingJournal();
        applyPendingJournal(state, pendingJournal);
        lastQueueFingerprint = queueFingerprint(state);
        lastGlobalFingerprint = globalFingerprint(state);
        await flushRemotePrimary();
        removeRemoteImportMarker();
        return state;
      }

      if (importMarker && !remotePrimaryValue) {
        throw new Error('A partial Supabase import is recorded. Set SUPABASE_REMOTE_PRIMARY=true to resume it safely.');
      }

      if (fsApi.existsSync(pendingPath)) {
        throw new Error('A Supabase pending journal exists without its primary marker. Startup was stopped for manual recovery.');
      }

      const local = load();
      const localHasData = hasLocalData(local);
      const remoteSnapshot = await remoteStorage.fetchSnapshot();
      const remoteHasData = remoteStorage.hasData(remoteSnapshot);

      if (importMarker) {
        if (!localHasData) {
          throw new Error('A partial Supabase import is recorded but the original local snapshot is missing or empty. Startup was stopped for manual recovery.');
        }
        remoteInitialized = true;
        for (const userId of Object.keys(local.users || {})) dirtyUserIds.add(userId);
        queueDirty = true;
        globalDirty = true;
        lastQueueFingerprint = queueFingerprint(local);
        lastGlobalFingerprint = globalFingerprint(local);
        await flushStorage();
        await activateRemotePrimary();
        removeRemoteImportMarker();
        return state;
      }

      if (remoteHasData) {
        if (localHasData && (!local.storageMeta || local.storageMeta.driver !== 'supabase')) {
          throw new Error(
            'Both local encrypted storage and Supabase contain data, but no completed migration marker exists. ' +
            'Startup was stopped to avoid overwriting either copy.'
          );
        }

        remoteInitialized = true;
        if (localHasData && local.storageMeta.pendingRemoteSync === true) {
          if (remotePrimaryValue) writeRemoteImportMarker();
          for (const userId of Object.keys(local.users || {})) dirtyUserIds.add(userId);
          queueDirty = true;
          globalDirty = true;
          lastQueueFingerprint = queueFingerprint(local);
          lastGlobalFingerprint = globalFingerprint(local);
          await flushStorage();
          await activateRemotePrimary();
          return state;
        }

        state = remoteStorage.fromSnapshot(remoteSnapshot);
        state.storageMeta = {
          driver: 'supabase',
          version: 1,
          pendingRemoteSync: false,
          lastRemoteSyncAt: Number(local.storageMeta && local.storageMeta.lastRemoteSyncAt) || Date.now()
        };
        lastQueueFingerprint = queueFingerprint(state);
        lastGlobalFingerprint = globalFingerprint(state);
        if (!remotePrimaryValue) saveLocalOnly();
        await activateRemotePrimary();
        return state;
      }

      const localSnapshotExists = fsApi.existsSync(filePath) || fsApi.existsSync(backupPath);
      if (!localHasData && !localSnapshotExists && !allowEmptyBootstrap) {
        throw new Error(
          'Supabase is empty and no local encrypted snapshot exists. ' +
          'Set SUPABASE_ALLOW_EMPTY_BOOTSTRAP=true only after confirming this is a new empty deployment.'
        );
      }

      if (remotePrimaryValue && localHasData) writeRemoteImportMarker();
      remoteInitialized = true;
      if (localHasData) {
        for (const userId of Object.keys(local.users || {})) dirtyUserIds.add(userId);
        queueDirty = true;
        globalDirty = true;
        lastQueueFingerprint = queueFingerprint(local);
        lastGlobalFingerprint = globalFingerprint(local);
        await flushStorage();
      }
      state.storageMeta = {
        driver: 'supabase',
        version: 1,
        pendingRemoteSync: false,
        lastRemoteSyncAt: Number(state.storageMeta && state.storageMeta.lastRemoteSyncAt) || Date.now()
      };
      lastQueueFingerprint = queueFingerprint(state);
      lastGlobalFingerprint = globalFingerprint(state);
      if (!remotePrimaryValue) saveLocalOnly();
      await activateRemotePrimary();
      return state;
    })();

    try {
      return await remoteInitPromise;
    } finally {
      remoteInitPromise = null;
    }
  }

  async function flushStorage() {
    if (!remoteStorage) return true;
    if (remotePrimaryReady) return flushRemotePrimary();
    if (!remoteInitialized) {
      throw new Error('Supabase storage has not been initialized.');
    }
    if (remoteFlushPromise) return remoteFlushPromise;

    remoteFlushPromise = (async () => {
      while (dirtyUserIds.size || queueDirty || globalDirty) {
        const userIds = [...dirtyUserIds];
        userIds.forEach((id) => dirtyUserIds.delete(id));
        const writeQueue = queueDirty;
        const writeGlobal = globalDirty;
        queueDirty = false;
        globalDirty = false;

        try {
          if (writeGlobal) {
            const current = load();
            await remoteStorage.syncGlobal({
              promocodes: cloneJson(current.promocodes || {}),
              adminLogs: cloneJson(current.adminLogs || [])
            });
          }

          for (const userId of userIds) {
            const current = load();
            const user = current.users[userId];
            if (user) await remoteStorage.syncUser(userId, cloneJson(user));
          }

          if (writeQueue) {
            const current = load();
            await remoteStorage.syncQueue({
              queue: cloneJson(current.queue || []),
              processedUpdateIds: cloneJson(current.processedUpdateIds || []),
              deadLetterUpdates: cloneJson(current.deadLetterUpdates || [])
            });
          }
        } catch (error) {
          userIds.forEach((id) => dirtyUserIds.add(id));
          if (writeQueue) queueDirty = true;
          if (writeGlobal) globalDirty = true;
          throw error;
        }
      }

      const current = load();
      current.storageMeta = {
        driver: 'supabase',
        version: 1,
        pendingRemoteSync: false,
        lastRemoteSyncAt: Date.now()
      };
      if (!remotePrimaryValue) saveLocalOnly();
      return true;
    })().finally(() => {
      remoteFlushPromise = null;
    });
    return remoteFlushPromise;
  }

  function queueUserKey(update, updateId) {
    const callbackQuery = update && update.callback_query;
    const chosenInlineResult = update && update.chosen_inline_result;
    const inlineQuery = update && update.inline_query;
    const message = update && (update.message || update.edited_message || update.channel_post ||
      (callbackQuery && callbackQuery.message));
    const userId = (callbackQuery && callbackQuery.from && callbackQuery.from.id) ||
      (chosenInlineResult && chosenInlineResult.from && chosenInlineResult.from.id) ||
      (inlineQuery && inlineQuery.from && inlineQuery.from.id) ||
      (message && message.from && message.from.id);
    const chatId = message && message.chat && message.chat.id;
    return userId != null ? String(userId) : (chatId != null ? String(chatId) : 'update:' + String(updateId));
  }

  function queueItem(updateId) {
    return load().queue.find((item) => item.updateId === updateId) || null;
  }

  function enqueueUpdate(update) {
    if (!update || !Number.isSafeInteger(update.update_id) || update.update_id < 0) {
      const error = new Error('Telegram update is missing a valid update_id.');
      error.status = 400;
      throw error;
    }
    const current = load();
    const id = update.update_id;
    const duplicate = current.processedUpdateIds.includes(id) ||
      current.queue.some((item) => item.updateId === id) ||
      current.deadLetterUpdates.some((item) => item.updateId === id);
    if (duplicate) return { accepted: false, duplicate: true, updateId: id };
    if (current.queue.length >= MAX_PENDING_UPDATES) {
      const error = new Error('Telegram update queue is full.');
      error.status = 503;
      throw error;
    }
    current.queue.push({
      updateId: id,
      userKey: queueUserKey(update, id),
      update,
      status: 'queued',
      attempts: 0,
      nextAttemptAt: Date.now(),
      createdAt: Date.now(),
      outbox: []
    });
    save();
    return { accepted: true, duplicate: false, updateId: id };
  }

  function recoverProcessingUpdates() {
    const current = load();
    let changed = false;
    for (const item of current.queue) {
      if (item.status === 'processing') {
        item.status = 'queued';
        item.nextAttemptAt = Date.now();
        item.recoveredAt = Date.now();
        changed = true;
      }
    }
    if (changed) save();
    return changed;
  }

  function claimNextUpdate(activeUserKeys = [], now = Date.now()) {
    const current = load();
    const blocked = new Set(activeUserKeys.map(String));
    for (const item of current.queue) {
      const userKey = String(item.userKey || queueUserKey(item.update, item.updateId));
      if (item.status === 'processing') {
        blocked.add(userKey);
        continue;
      }
      if (blocked.has(userKey)) continue;
      if (item.status !== 'queued' || Number(item.nextAttemptAt || 0) > now) {
        blocked.add(userKey);
        continue;
      }
      item.status = 'processing';
      item.attempts = Math.max(0, Number(item.attempts) || 0) + 1;
      item.startedAt = now;
      save();
      return {
        updateId: item.updateId,
        userKey,
        update: item.update,
        attempts: item.attempts,
        createdAt: item.createdAt
      };
    }
    return null;
  }

  function appendOutbox(updateId, message) {
    const item = queueItem(updateId);
    if (!item) throw new Error('The queued Telegram update no longer exists.');
    const index = item.outbox.length;
    const supportedKind = ['document', 'rich_message', 'edit_message', 'edit_rich_message', 'inline_edit_message'];
    const requestedKind = String(message.kind || '');
    const entry = {
      chatId: message.chatId,
      kind: supportedKind.includes(requestedKind) ? requestedKind : 'message',
      text: String(message.text == null ? '' : message.text),
      options: message.options || {},
      status: 'pending',
      createdAt: Date.now()
    };
    if (entry.kind === 'edit_message' || entry.kind === 'edit_rich_message') {
      const messageId = Number(message.messageId);
      if (!Number.isSafeInteger(messageId) || messageId <= 0) {
        throw new TypeError('A valid Telegram message ID is required for an edit operation.');
      }
      entry.messageId = messageId;
      if (message.replyMarkup != null) entry.replyMarkup = message.replyMarkup;
    } else if (entry.kind === 'inline_edit_message') {
      const inlineMessageId = String(message.inlineMessageId || '').trim();
      if (!inlineMessageId || inlineMessageId.length > 512) {
        throw new TypeError('A valid Telegram inline message ID is required for an edit operation.');
      }
      entry.inlineMessageId = inlineMessageId;
      if (message.replyMarkup != null) entry.replyMarkup = message.replyMarkup;
    }
    if (entry.kind === 'document') {
      entry.fileName = String(message.fileName || 'code.txt').slice(0, 120);
      entry.mimeType = String(message.mimeType || 'text/plain; charset=utf-8').slice(0, 100);
      entry.caption = String(message.caption || '').slice(0, 900);
      entry.contentBase64 = String(message.contentBase64 || '');
    } else if (entry.kind === 'rich_message' || entry.kind === 'edit_rich_message') {
      if (!message.richMessage || typeof message.richMessage !== 'object' ||
          Array.isArray(message.richMessage)) {
        throw new TypeError('A valid Telegram Rich Message is required.');
      }
      entry.richMessage = message.richMessage;
    }
    item.outbox.push(entry);
    save();
    return { index };
  }

  function isLegacyGenerationIndicator(entry) {
    if (!entry || entry.kind !== 'message') return false;
    return /^(?:Генерируем ответ|Generating response)\.\.\.\s*\(\d+\s*(?:сек\.?|sec\.?)\)$/i
      .test(String(entry.text || '').trim());
  }

  function getOutboxState(updateId) {
    const item = queueItem(updateId);
    if (!item) return { exists: false, pending: [] };
    return {
      exists: item.outbox.some((entry) =>
        entry.status !== 'discarded' && !isLegacyGenerationIndicator(entry)),
      pending: item.outbox.map((entry, index) => ({ ...entry, index }))
        .filter((entry) => entry.status === 'pending' && !isLegacyGenerationIndicator(entry))
    };
  }

  function getGenerationIndicator(updateId) {
    const item = queueItem(updateId);
    const indicator = item && item.generationIndicator;
    if (!indicator || !Number.isSafeInteger(Number(indicator.messageId)) ||
        !Number.isSafeInteger(Number(indicator.chatId))) return null;
    return { chatId: Number(indicator.chatId), messageId: Number(indicator.messageId) };
  }

  function setGenerationIndicator(updateId, indicator) {
    const item = queueItem(updateId);
    if (!item) throw new Error('The queued Telegram update no longer exists.');
    const chatId = Number(indicator && indicator.chatId);
    const messageId = Number(indicator && indicator.messageId);
    if (!Number.isSafeInteger(chatId) || !Number.isSafeInteger(messageId) || messageId <= 0) {
      throw new TypeError('A valid Telegram generation indicator is required.');
    }
    item.generationIndicator = { chatId, messageId, updatedAt: Date.now() };
    save();
    return true;
  }

  function clearGenerationIndicator(updateId) {
    const item = queueItem(updateId);
    if (!item || !item.generationIndicator) return false;
    delete item.generationIndicator;
    save();
    return true;
  }

  function markOutboxDelivered(updateId, index) {
    const item = queueItem(updateId);
    if (!item || !item.outbox[index]) return false;
    if (item.outbox[index].status !== 'delivered') {
      item.outbox[index].status = 'delivered';
      item.outbox[index].deliveredAt = Date.now();
      save();
    }
    return true;
  }

  function discardOutbox(updateId, index) {
    const item = queueItem(updateId);
    if (!item || !item.outbox[index]) return false;
    if (item.outbox[index].status === 'pending') {
      item.outbox[index].status = 'discarded';
      item.outbox[index].discardedAt = Date.now();
      save();
    }
    return true;
  }

  function completeUpdate(updateId) {
    const current = load();
    const index = current.queue.findIndex((item) => item.updateId === updateId);
    if (index < 0) return false;
    current.queue.splice(index, 1);
    current.processedUpdateIds.push(updateId);
    if (current.processedUpdateIds.length > MAX_PROCESSED_UPDATE_IDS) {
      current.processedUpdateIds.splice(0, current.processedUpdateIds.length - MAX_PROCESSED_UPDATE_IDS);
    }
    save();
    return true;
  }

  function retryUpdate(updateId, error, retryOptions = {}) {
    const current = load();
    const index = current.queue.findIndex((item) => item.updateId === updateId);
    if (index < 0) return { retried: false, deadLettered: false };
    const item = current.queue[index];
    const attempts = Math.max(1, Number(item.attempts) || 1);
    const errorCode = Number(error && (error.telegramErrorCode || error.status)) || null;
    const permanentTelegramError = errorCode >= 400 && errorCode < 500 && errorCode !== 429;
    const maxAttempts = Math.max(1, Number(retryOptions.maxAttempts) || DEFAULT_MAX_UPDATE_ATTEMPTS);

    if (permanentTelegramError || attempts >= maxAttempts) {
      current.queue.splice(index, 1);
      current.deadLetterUpdates.push({
        updateId,
        userKey: item.userKey,
        attempts,
        errorCode,
        errorName: String(error && error.name || 'Error').slice(0, 80),
        failedAt: Date.now()
      });
      if (current.deadLetterUpdates.length > MAX_DEAD_LETTERS) {
        current.deadLetterUpdates.splice(0, current.deadLetterUpdates.length - MAX_DEAD_LETTERS);
      }
      save();
      return { retried: false, deadLettered: true };
    }

    const exponential = Math.min(5 * 60_000, 1_000 * (2 ** Math.min(attempts - 1, 8)));
    const retryAfter = Math.max(0, Number(error && error.retryAfterSeconds) || 0) * 1000;
    const delay = Math.min(15 * 60_000, Math.max(exponential, retryAfter));
    item.status = 'queued';
    item.nextAttemptAt = Date.now() + delay;
    item.lastErrorCode = errorCode;
    item.lastErrorName = String(error && error.name || 'Error').slice(0, 80);
    item.lastFailedAt = Date.now();
    save();
    return { retried: true, deadLettered: false, retryAt: item.nextAttemptAt };
  }

  function getQueueStats() {
    const current = load();
    const now = Date.now();
    const queued = current.queue.filter((item) => item.status === 'queued');
    const processing = current.queue.filter((item) => item.status === 'processing');
    const oldest = current.queue.reduce((min, item) => Math.min(min, Number(item.createdAt) || now), now);
    return {
      pending: queued.length,
      processing: processing.length,
      total: current.queue.length,
      deadLettered: current.deadLetterUpdates.length,
      oldestPendingAgeMs: current.queue.length ? Math.max(0, now - oldest) : 0,
      capacity: MAX_PENDING_UPDATES,
      recoveredFromBackup
    };
  }


  function wrapUserForRemotePrimary(userId, value) {
    if (!remotePrimaryReady || !value || typeof value !== 'object') return value;
    const array = Array.isArray(value);
    const prototype = Object.getPrototypeOf(value);
    if (!array && prototype !== Object.prototype && prototype !== null) return value;
    const cached = userProxyCache.get(value);
    if (cached) return cached;
    const proxy = new Proxy(value, {
      get(target, property, receiver) {
        return wrapUserForRemotePrimary(userId, Reflect.get(target, property, receiver));
      },
      set(target, property, nextValue) {
        const previous = Reflect.get(target, property, target);
        const changed = !Object.is(previous, nextValue);
        const saved = Reflect.set(target, property, nextValue, target);
        if (saved && changed) dirtyUserIds.add(String(userId));
        return saved;
      },
      deleteProperty(target, property) {
        const existed = Object.prototype.hasOwnProperty.call(target, property);
        const deleted = Reflect.deleteProperty(target, property);
        if (deleted && existed) dirtyUserIds.add(String(userId));
        return deleted;
      },
      defineProperty(target, property, descriptor) {
        const defined = Reflect.defineProperty(target, property, descriptor);
        if (defined) dirtyUserIds.add(String(userId));
        return defined;
      }
    });
    userProxyCache.set(value, proxy);
    return proxy;
  }

  function getUser(userId) {
    const current = load();
    const id = String(userId);
    const existed = !!current.users[id];
    const snapshotBeforeNormalization = remotePrimaryReady && existed
      ? JSON.stringify(current.users[id])
      : null;
    if (!current.users[id]) {
      current.users[id] = {
        apiKey: '',
        apiBaseUrl: options.apiBaseUrl || DEFAULT_API_BASE_URL,
        apiProviderId: findProviderByUrl(options.apiBaseUrl || DEFAULT_API_BASE_URL)?.id || 'custom',
        apiProtocol: 'openai',
        apiAuthType: 'bearer',
        modelsEndpoint: true,
        model: options.defaultModel || DEFAULT_MODEL,
        settings: {},
        activeChatId: null,
        telegramTopics: { welcome: null, settings: null, chats: {} },
        chats: []
      };
    }
    const user = current.users[id];
    if (typeof user.apiKey !== 'string') user.apiKey = '';
    if (!normalizeApiBase(user.apiBaseUrl)) user.apiBaseUrl = options.apiBaseUrl || DEFAULT_API_BASE_URL;
    user.apiProviderId = findProviderByUrl(user.apiBaseUrl)?.id || 'custom';
    if (!['openai', 'anthropic'].includes(user.apiProtocol)) user.apiProtocol = 'openai';
    if (!['bearer', 'key', 'api-key', 'x-api-key'].includes(user.apiAuthType)) user.apiAuthType = 'bearer';
    user.modelsEndpoint = user.modelsEndpoint !== false;
    if (!user.settings || typeof user.settings !== 'object' || Array.isArray(user.settings)) user.settings = {};
    if (!user.telegramTopics || typeof user.telegramTopics !== 'object' || Array.isArray(user.telegramTopics)) {
      user.telegramTopics = { welcome: null, settings: null, chats: {} };
    }
    if (!user.telegramTopics.chats || typeof user.telegramTopics.chats !== 'object' || Array.isArray(user.telegramTopics.chats)) {
      user.telegramTopics.chats = {};
    }
    if (!Number.isSafeInteger(Number(user.telegramTopics.welcome))) user.telegramTopics.welcome = null;
    if (!Number.isSafeInteger(Number(user.telegramTopics.settings))) user.telegramTopics.settings = null;
    if (!Array.isArray(user.chats)) user.chats = [];
    if (!user.model && user.modelExplicit !== true) {
      const provider = findProviderByUrl(user.apiBaseUrl);
      user.model = provider && provider.defaultModel
        ? provider.defaultModel
        : (provider && provider.id !== 'openrouter' ? (options.defaultModel || '') : (options.defaultModel || DEFAULT_MODEL));
    }
    for (const chat of user.chats) {
      if (!chat || typeof chat !== 'object') continue;
      if (typeof chat.id !== 'string' || !chat.id) chat.id = crypto.randomUUID();
      if (!Array.isArray(chat.messages)) chat.messages = [];
      chat.messages.forEach((item, index) => {
        if (!item || typeof item !== 'object') return;
        if (typeof item.id !== 'string' || !item.id) item.id = 'legacy_' + chat.id + '_' + index;
        if (!Number.isFinite(Number(item.createdAt))) item.createdAt = Number(chat.createdAt) || Date.now();
      });
    }
    if (remotePrimaryReady) {
      if (!existed || JSON.stringify(user) !== snapshotBeforeNormalization) dirtyUserIds.add(id);
      return wrapUserForRemotePrimary(id, user);
    }
    dirtyUserIds.add(id);
    return user;
  }


  function adminUserSnapshot(userId, raw, now = Date.now()) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const pro = raw.pro && typeof raw.pro === 'object' && !Array.isArray(raw.pro) ? raw.pro : {};
    const expiresAt = Math.max(0, Number(pro.expiresAt) || 0);
    const trialExpiresAt = Math.max(0, Number(pro.trialExpiresAt) || 0);
    const payments = Array.isArray(pro.payments) ? pro.payments : [];
    const promoRedemptions = Array.isArray(pro.promoRedemptions) ? pro.promoRedemptions : [];
    return {
      id: String(userId),
      hasApiKey: typeof raw.apiKey === 'string' && raw.apiKey.length > 0,
      providerId: String(raw.apiProviderId || 'custom').slice(0, 40),
      model: String(raw.model || '').slice(0, 100),
      chatCount: Array.isArray(raw.chats) ? raw.chats.length : 0,
      termsAccepted: typeof raw.termsAcceptedVersion === 'string' && raw.termsAcceptedVersion.length > 0,
      proExpiresAt: expiresAt,
      proActive: expiresAt > now,
      remainingDays: expiresAt > now ? Math.ceil((expiresAt - now) / 86_400_000) : 0,
      trialActive: expiresAt > now && trialExpiresAt > now && payments.length === 0 && promoRedemptions.length === 0,
      paymentCount: payments.length,
      promoRedemptionCount: promoRedemptions.length
    };
  }

  function getAdminOverview(now = Date.now()) {
    const current = load();
    const users = Object.entries(current.users);
    let activePro = 0;
    let activeTrials = 0;
    for (const [id, raw] of users) {
      const item = adminUserSnapshot(id, raw, now);
      if (!item) continue;
      if (item.proActive) activePro += 1;
      if (item.trialActive) activeTrials += 1;
    }
    const promoCodes = Object.values(current.promocodes);
    return {
      totalUsers: users.length,
      activePro,
      activeTrials,
      promoCodes: promoCodes.length,
      enabledPromoCodes: promoCodes.filter((item) => item && item.enabled === true).length,
      queue: getQueueStats()
    };
  }

  function getAdminUser(userId, now = Date.now()) {
    const current = load();
    const id = String(userId);
    if (!Object.prototype.hasOwnProperty.call(current.users, id)) return null;
    return adminUserSnapshot(id, current.users[id], now);
  }

  function listAdminUsers(options = {}) {
    const current = load();
    const now = Number(options.now) || Date.now();
    const pageSize = Math.max(1, Math.min(20, Math.round(Number(options.pageSize) || 8)));
    const page = Math.max(0, Math.round(Number(options.page) || 0));
    const query = String(options.query || '').trim();
    let users = Object.entries(current.users)
      .map(([id, raw]) => adminUserSnapshot(id, raw, now))
      .filter(Boolean);
    if (query) users = users.filter((item) => item.id.includes(query));
    if (options.onlyPro === true) users = users.filter((item) => item.proActive);
    users.sort((a, b) => b.id.localeCompare(a.id, undefined, { numeric: true }));
    const total = users.length;
    const pageCount = Math.max(1, Math.ceil(total / pageSize));
    const safePage = Math.min(page, pageCount - 1);
    return {
      users: users.slice(safePage * pageSize, (safePage + 1) * pageSize),
      total,
      page: safePage,
      pageSize,
      pageCount,
      hasPrevious: safePage > 0,
      hasNext: safePage + 1 < pageCount
    };
  }

  function appendAdminLog(entry = {}) {
    const current = load();
    if (!Array.isArray(current.adminLogs)) current.adminLogs = [];
    const record = {
      at: Date.now(),
      actorId: String(entry.actorId || '').slice(0, 32),
      action: String(entry.action || 'unknown').slice(0, 48),
      targetId: entry.targetId == null ? '' : String(entry.targetId).slice(0, 32),
      summary: String(entry.summary || '').replace(/[\r\n\t]+/g, ' ').slice(0, 180)
    };
    current.adminLogs.push(record);
    if (current.adminLogs.length > 300) {
      current.adminLogs.splice(0, current.adminLogs.length - 300);
    }
    save();
    return { ...record };
  }

  function listAdminLogs(limit = 10) {
    const current = load();
    const safeLimit = Math.max(1, Math.min(50, Math.round(Number(limit) || 10)));
    return (Array.isArray(current.adminLogs) ? current.adminLogs : [])
      .slice(-safeLimit).reverse().map((item) => ({
        at: Number(item.at) || 0,
        actorId: String(item.actorId || ''),
        action: String(item.action || ''),
        targetId: String(item.targetId || ''),
        summary: String(item.summary || '')
      }));
  }

  function createPromoCode(code, details = {}) {
    const normalized = String(code || '').trim().toUpperCase();
    const days = Math.round(Number(details.days));
    const maxUses = Math.round(Number(details.maxUses));
    if (!/^[A-Z0-9_-]{4,32}$/.test(normalized)) return { ok: false, reason: 'invalid_code' };
    if (!Number.isInteger(days) || days < 1 || days > 365) return { ok: false, reason: 'invalid_days' };
    if (!Number.isInteger(maxUses) || maxUses < 0 || maxUses > 100000) return { ok: false, reason: 'invalid_limit' };
    const current = load();
    if (current.promocodes[normalized]) return { ok: false, reason: 'exists' };
    current.promocodes[normalized] = {
      days, maxUses, enabled: true, createdAt: Number(details.createdAt) || Date.now(),
      createdBy: String(details.createdBy || ''), redemptions: []
    };
    try { save(); } catch (error) { delete current.promocodes[normalized]; throw error; }
    return { ok: true, code: normalized, days, maxUses };
  }

  function disablePromoCode(code) {
    const normalized = String(code || '').trim().toUpperCase();
    const promo = load().promocodes[normalized];
    if (!promo) return false;
    const previous = promo.enabled;
    const previousDisabledAt = promo.disabledAt;
    promo.enabled = false;
    promo.disabledAt = Date.now();
    try { save(); } catch (error) {
      promo.enabled = previous;
      if (previousDisabledAt === undefined) delete promo.disabledAt;
      else promo.disabledAt = previousDisabledAt;
      throw error;
    }
    return true;
  }

  function listPromoCodes() {
    const records = load().promocodes;
    return Object.keys(records).sort().map((code) => ({
      code, days: Number(records[code].days) || 0, maxUses: Number(records[code].maxUses) || 0,
      enabled: records[code].enabled === true,
      uses: Array.isArray(records[code].redemptions) ? records[code].redemptions.length : 0,
      createdAt: Number(records[code].createdAt) || 0
    }));
  }

  function redeemPromoCode(code, userId, now = Date.now()) {
    const normalized = String(code || '').trim().toUpperCase();
    const current = load();
    const promo = current.promocodes[normalized];
    if (!promo) return { ok: false, reason: 'not_found' };
    if (promo.enabled !== true) return { ok: false, reason: 'disabled' };
    const days = Number(promo.days);
    if (!Number.isInteger(days) || days < 1 || days > 365) return { ok: false, reason: 'invalid' };
    if (Number(promo.expiresAt) > 0 && Number(promo.expiresAt) <= now) {
      promo.enabled = false; save(); return { ok: false, reason: 'expired' };
    }
    if (!Array.isArray(promo.redemptions)) promo.redemptions = [];
    const id = String(userId);
    if (promo.redemptions.some((item) => item && String(item.userId) === id)) {
      return { ok: false, reason: 'already_used' };
    }
    const maxUses = Math.max(0, Number(promo.maxUses) || 0);
    if (maxUses > 0 && promo.redemptions.length >= maxUses) return { ok: false, reason: 'limit' };
    const user = getUser(id);
    if (!user.pro || typeof user.pro !== 'object' || Array.isArray(user.pro)) user.pro = {};
    if (!Array.isArray(user.pro.promoRedemptions)) user.pro.promoRedemptions = [];
    const previousPro = JSON.parse(JSON.stringify(user.pro));
    const previousRedemptions = promo.redemptions.slice();
    const currentExpiry = Math.max(now, Number(user.pro.expiresAt) || 0);
    user.pro.expiresAt = currentExpiry + days * 24 * 60 * 60 * 1000;
    user.pro.promoRedemptions.push({ code: normalized, redeemedAt: now, days });
    promo.redemptions.push({ userId: id, redeemedAt: now });
    try { save(); } catch (error) {
      user.pro = previousPro; promo.redemptions = previousRedemptions; throw error;
    }
    return { ok: true, code: normalized, days, expiresAt: user.pro.expiresAt };
  }

  return {
    enabled: !!encryptionKey,
    filePath,
    backupPath,
    getUser,
    save,
    enqueueUpdate,
    recoverProcessingUpdates,
    claimNextUpdate,
    appendOutbox,
    getOutboxState,
    getGenerationIndicator,
    setGenerationIndicator,
    clearGenerationIndicator,
    markOutboxDelivered,
    discardOutbox,
    completeUpdate,
    retryUpdate,
    getQueueStats,
    getAdminOverview,
    getAdminUser,
    listAdminUsers,
    appendAdminLog,
    listAdminLogs,
    createPromoCode,
    disablePromoCode,
    listPromoCodes,
    redeemPromoCode,
    initialize: initializeStorage,
    flush: flushStorage,
    isRemote: !!remoteStorage,
    isRemotePrimary: remotePrimaryValue,
    isRemotePrimaryActive: () => remotePrimaryReady,
    exportState: () => cloneJson(load()),
    replaceState(next) {
      if (!next || next.version !== 1 || !next.users || typeof next.users !== 'object' ||
          Array.isArray(next.users)) {
        throw new TypeError('Invalid TG Nexus storage state.');
      }
      state = cloneJson(next);
      for (const userId of Object.keys(state.users)) dirtyUserIds.add(userId);
      queueDirty = true;
      globalDirty = true;
      save();
      return true;
    }
  };