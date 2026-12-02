  const GITHUB_REPOSITORY_PAGE_SIZE = 12;

  function githubConnectorManager() {
    return options.githubConnector && typeof options.githubConnector === 'object'
      ? options.githubConnector : null;
  }

  function githubButton(text, callbackData) {
    return { text: String(text).slice(0, 60), callback_data: callbackData };
  }

  async function renderGitHubConnectorMessage(chatId, user, text, rows, query = null) {
    const markup = { inline_keyboard: Array.isArray(rows) ? rows : [] };
    if (query && query.message && query.message.message_id) {
      try {
        await editTelegramMessage(chatId, query.message.message_id, text, markup);
      } catch {
        await sendTelegramMessage(chatId, text, { reply_markup: markup });
      }
      await safeAnswerCallback(query.id);
      return;
    }
    await sendTelegramMessage(chatId, text, { reply_markup: markup });
  }

  function githubBackRows(user) {
    return [[githubButton(uiText(user, '← До налаштувань', '← Back to settings'), 'gh:settings')]];
  }

  async function sendGitHubConnectorPanel(chatId, user, query = null) {
    const t = (uk, en) => uiText(user, uk, en);
    const manager = githubConnectorManager();
    if (!manager) {
      await renderGitHubConnectorMessage(
        chatId, user,
        t('GitHub-конектор недоступний: модуль не підключено до backend.',
          'GitHub connector is unavailable because its backend module is not attached.'),
        githubBackRows(user), query
      );
      return;
    }

    let status = manager.getStatus(user.id);
    if (!status.storageReady) {
      await renderGitHubConnectorMessage(
        chatId, user,
        t('Захищене сховище недоступне. Підключення GitHub зараз неможливе.',
          'Encrypted storage is unavailable. GitHub cannot be connected right now.'),
        githubBackRows(user), query
      );
      return;
    }

    if (!status.configured) {
      const missing = typeof manager.configurationErrors === 'function'
        ? manager.configurationErrors() : [];
      const rows = githubBackRows(user);
      await renderGitHubConnectorMessage(
        chatId, user,
        t(
          'GitHub-конектор ще не налаштований на сервері.\n\nАдміністратор має один раз налаштувати спільну реєстрацію TG Nexus GitHub App у Render. Це НЕ підключає GitHub-акаунт адміністратора до користувачів. Після налаштування кожен користувач окремо увійде у власний GitHub і вибере лише свої репозиторії.\n\nПотрібні змінні Render:\n',
          'The GitHub connector is not configured on the server yet.\n\nAn administrator must configure the shared TG Nexus GitHub App registration in Render once. This does NOT connect the administrator’s GitHub account to users. After setup, every Telegram user signs in to their own GitHub account and selects only their own repositories.\n\nRequired Render variables:\n'
        ) + missing.map((name) => '• ' + name).join('\n') +
        t('\n\nСекретні значення не надсилайте в Telegram.',
          '\n\nDo not send secret values in Telegram.'),
        rows, query
      );
      return;
    }

    if (!status.connected) {
      const rows = [
        [githubButton(t('🔗 Подключить GitHub', '🔗 Connect GitHub'), 'gh:connect')],
        githubBackRows(user)[0]
      ];
      await renderGitHubConnectorMessage(
        chatId, user,
        t(
          'Ваш GitHub ещё не подключён. Нажмите кнопку ниже и войдите именно в тот GitHub-аккаунт, который хотите привязать к ЭТОМУ Telegram-профилю. Каждый пользователь TG Nexus подключает собственный аккаунт независимо от остальных.',
          'Your GitHub is not connected yet. Press the button below and sign in to the GitHub account you want linked to THIS Telegram profile. Every TG Nexus user connects their own account independently.'
        ),
        rows, query
      );
      return;
    }

    if (!status.selectedRepository) {
      let installations = [];
      let installationError = '';
      try {
        installations = await manager.listInstallations(user.id);
      } catch (error) {
        installationError = sanitizeProviderError(error && error.message || 'GitHub installations could not be loaded.');
      }

      const rows = [];
      if (installations.length) {
        for (const installation of installations.slice(0, 8)) {
          const permissions = installation.permissions || {};
          const ready = permissions.contents === 'read' && permissions.issues === 'read' &&
            permissions.pull_requests === 'read';
          rows.push([githubButton(
            (ready ? '📁 ' : '⚠️ ') + installation.account + ' · ' + installation.targetType,
            'gh:i:' + installation.id
          )]);
        }
      }
      try {
        rows.push([{
          text: t('⚙️ Установить / настроить GitHub App', '⚙️ Install / configure GitHub App'),
          url: manager.getInstallUrl()
        }]);
      } catch {}
      rows.push([githubButton(t('↻ Обновить список', '↻ Refresh list'), 'gh:refresh')]);
      rows.push(githubBackRows(user)[0]);

      let body = t('GitHub подключён: ', 'GitHub connected: ') + '@' + status.login + '\n\n';
      if (installationError) {
        body += t('Не удалось получить установки: ', 'Could not load installations: ') + installationError + '\n\n';
      }
      if (!installations.length) {
        body += t(
          'Теперь установите TG Nexus GitHub App на свой аккаунт или организацию. Выберите только те репозитории, которые хотите открыть ИИ.',
          'Now install the TG Nexus GitHub App on your account or organization. Select only the repositories you want to expose to AI.'
        );
      } else {
        body += t('Выберите установку GitHub App, затем выберите один репозиторий.',
          'Choose a GitHub App installation, then select one repository.');
        body += '\n\n' + t(
          '⚠️ Установки без разрешений Contents, Issues и Pull requests = Read-only нужно настроить заново.',
          '⚠️ Installations missing Contents, Issues and Pull requests = Read-only must be updated.'
        );
      }
      await renderGitHubConnectorMessage(chatId, user, body, rows, query);
      return;
    }

    const enabled = status.enabled === true;
    const rows = [
      [githubButton(
        enabled ? t('⏸ Выключить для ИИ', '⏸ Disable for AI') : t('✅ Разрешить ИИ доступ', '✅ Enable for AI'),
        'gh:toggle'
      )],
      [githubButton(t('📁 Выбрать другой репозиторий', '📁 Choose another repository'), 'gh:choose')],
      [githubButton(t('🔌 Отключить GitHub', '🔌 Disconnect GitHub'), 'gh:disconnect')],
      githubBackRows(user)[0]
    ];
    await renderGitHubConnectorMessage(
      chatId, user,
      t('Ваш GitHub-аккаунт: ', 'Your GitHub account: ') + '@' + status.login +
      '\n' + t('Репозиторий этого Telegram-профиля: ', 'Repository for this Telegram profile: ') + status.selectedRepository +
      '\n' + t('Доступ ИИ: ', 'AI access: ') +
      (enabled ? t('разрешён (только чтение)', 'enabled (read-only)') : t('выключен', 'disabled')) +
      '\n\n' + t(
        'Это подключение принадлежит только вашему Telegram-профилю. Другие пользователи должны отдельно авторизовать свои GitHub-аккаунты. ИИ сможет читать код, коммиты, Issues и Pull Requests только выбранного вами репозитория; изменение и удаление данных отключены.',
        'This connection belongs only to your Telegram profile. Other users must authorize their own GitHub accounts separately. AI can read code, commits, Issues and Pull Requests only in the repository you selected; editing and deleting data are disabled.'
      ),
      rows, query
    );
  }

  async function sendGitHubRepositoryPicker(chatId, user, installationId, page = 0, query = null) {
    const t = (uk, en) => uiText(user, uk, en);
    const manager = githubConnectorManager();
    if (!manager) return sendGitHubConnectorPanel(chatId, user, query);

    const repositories = await manager.listRepositories(user.id, installationId);
    const pageCount = Math.max(1, Math.ceil(repositories.length / GITHUB_REPOSITORY_PAGE_SIZE));
    const safePage = Math.max(0, Math.min(pageCount - 1, Math.floor(Number(page) || 0)));
    const start = safePage * GITHUB_REPOSITORY_PAGE_SIZE;
    const visible = repositories.slice(start, start + GITHUB_REPOSITORY_PAGE_SIZE);
    const rows = visible.map((repository) => [
      githubButton(
        (repository.private ? '🔒 ' : '🌐 ') + repository.fullName,
        'gh:r:' + repository.id
      )
    ]);

    const navigation = [];
    if (safePage > 0) navigation.push(githubButton('← ' + t('Назад', 'Previous'), 'gh:p:' + installationId + ':' + (safePage - 1)));
    if (safePage + 1 < pageCount) navigation.push(githubButton(t('Далее', 'Next') + ' →', 'gh:p:' + installationId + ':' + (safePage + 1)));
    if (navigation.length) rows.push(navigation);
    rows.push([githubButton(t('← К установкам', '← Back to installations'), 'gh:choose')]);
    rows.push(githubBackRows(user)[0]);

    await renderGitHubConnectorMessage(
      chatId, user,
      t('Выберите репозиторий для ИИ.\n\nДоступно: ', 'Choose a repository for AI.\n\nAvailable: ') +
      repositories.length + '\n' +
      t('Страница ', 'Page ') + (safePage + 1) + '/' + pageCount +
      '\n\n' + t(
        'После выбора доступ будет ограничен этим репозиторием на уровне GitHub App.',
        'After selection, access will be restricted to this repository at the GitHub App level.'
      ),
      rows, query
    );
  }

  async function handleGitHubConnectorCommand(message, user) {
    const chatId = message && message.chat && message.chat.id;
    if (chatId == null || !user) return false;
    await sendGitHubConnectorPanel(chatId, user);
    return true;
  }

  async function sendGitHubInstallationPicker(chatId, user, query = null) {
    const t = (uk, en) => uiText(user, uk, en);
    const manager = githubConnectorManager();
    if (!manager) return sendGitHubConnectorPanel(chatId, user, query);
    const installations = await manager.listInstallations(user.id);
    if (!installations.length) return sendGitHubConnectorPanel(chatId, user, query);
    const rows = [];
    for (const installation of installations.slice(0, 8)) {
      const permissions = installation.permissions || {};
      const ready = permissions.contents === 'read' && permissions.issues === 'read' &&
        permissions.pull_requests === 'read';
      rows.push([githubButton(
        (ready ? '📁 ' : '⚠️ ') + installation.account + ' · ' + installation.targetType,
        'gh:i:' + installation.id
      )]);
    }
    try {
      rows.push([{
        text: t('⚙️ Установить / настроить GitHub App', '⚙️ Install / configure GitHub App'),
        url: manager.getInstallUrl()
      }]);
    } catch {}
    rows.push([githubButton(t('← Назад', '← Back'), 'gh:back')]);
    await renderGitHubConnectorMessage(
      chatId, user,
      t('Выберите установку TG Nexus GitHub App. Затем выберите один репозиторий.',
        'Choose the TG Nexus GitHub App installation. Then select one specific repository.'),
      rows, query
    );
  }

  async function handleGitHubConnectorCallback(query, user, data) {
    const manager = githubConnectorManager();
    const message = query && query.message;
    const userId = query && query.from && query.from.id;
    if (!manager || !message || !message.chat || userId == null ||
        String(user.id) !== String(userId) || Number(message.chat.id) !== Number(userId)) {
      await safeAnswerCallback(query && query.id, 'GitHub connector is available only in your private chat.');
      return true;
    }

    const t = (uk, en) => uiText(user, uk, en);
    try {
      if (data === 'gh:settings') {
        await renderSettingsCallback(query, user, 'main');
        return true;
      }
      if (data === 'gh:connect') {
        if (!manager.isConfigured()) {
          await sendGitHubConnectorPanel(message.chat.id, user, query);
          return true;
        }
        const authorizationUrl = await manager.beginOAuth(user.id);
        await renderGitHubConnectorMessage(
          message.chat.id, user,
          t('Откройте GitHub и подтвердите подключение TG Nexus. Ссылка действует 10 минут.',
            'Open GitHub and authorize TG Nexus. This link expires in 10 minutes.'),
          [[{ text: t('Продолжить на GitHub', 'Continue to GitHub'), url: authorizationUrl }],
           [githubButton(t('Отмена', 'Cancel'), 'gh:back')]],
          query
        );
        return true;
      }
      if (data === 'gh:back') {
        await sendGitHubConnectorPanel(message.chat.id, user, query);
        return true;
      }
      if (data === 'gh:refresh') {
        await sendGitHubConnectorPanel(message.chat.id, user, query);
        return true;
      }
      if (data === 'gh:choose') {
        await sendGitHubInstallationPicker(message.chat.id, user, query);
        return true;
      }
      if (data === 'gh:install') {
        const url = manager.getInstallUrl();
        await renderGitHubConnectorMessage(
          message.chat.id, user,
          t('Установите TG Nexus GitHub App только на те репозитории, которые хотите разрешить.',
            'Install the TG Nexus GitHub App only on the repositories you want to allow.'),
          [[{ text: t('Открыть GitHub App', 'Open GitHub App'), url }], [githubButton(t('← Назад', '← Back'), 'gh:refresh')]],
          query
        );
        return true;
      }

      if (data === 'gh:toggle') {
        const enabled = await manager.toggleEnabled(user.id);
        await sendGitHubConnectorPanel(message.chat.id, user, query);
        await safeAnswerCallback(query.id,
          enabled ? t('Доступ GitHub разрешён для ИИ.', 'GitHub access enabled for AI.')
            : t('Доступ GitHub выключен.', 'GitHub access disabled.'));
        return true;
      }
      if (data === 'gh:disconnect') {
        await manager.disconnect(user.id);
        await sendGitHubConnectorPanel(message.chat.id, user, query);
        await safeAnswerCallback(query.id, t(
          'GitHub отключён от TG Nexus. Установка приложения в GitHub не удалена.',
          'GitHub disconnected from TG Nexus. The GitHub App installation was not removed.'
        ));
        return true;
      }

      const installationMatch = data.match(/^gh:i:(\d{1,20})$/);
      if (installationMatch) {
        await sendGitHubRepositoryPicker(message.chat.id, user, Number(installationMatch[1]), 0, query);
        return true;
      }
      const pageMatch = data.match(/^gh:p:(\d{1,20}):(\d{1,4})$/);
      if (pageMatch) {
        await sendGitHubRepositoryPicker(
          message.chat.id, user, Number(pageMatch[1]), Number(pageMatch[2]), query
        );
        return true;
      }
      const repositoryMatch = data.match(/^gh:r:(\d{1,20})$/);
      if (repositoryMatch) {
        await manager.selectRepository(user.id, Number(repositoryMatch[1]));
        await sendGitHubConnectorPanel(message.chat.id, user, query);
        return true;
      }

      await safeAnswerCallback(query.id, t('Эта кнопка устарела. Откройте /connectors ещё раз.', 'This button has expired. Open /connectors again.'));
      return true;
    } catch (error) {
      const safeMessage = sanitizeProviderError(error && error.message || 'GitHub connector operation failed.').slice(0, 180);
      await safeAnswerCallback(query.id, safeMessage);
      try {
        await sendTelegramMessage(message.chat.id,
          t('Не удалось выполнить действие GitHub: ', 'GitHub action failed: ') + safeMessage,
          { reply_markup: { inline_keyboard: [[githubButton(t('↻ Открыть коннекторы', '↻ Open connectors'), 'gh:refresh')]] } });
      } catch {}
      return true;
    }
  }
