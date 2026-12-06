'use strict';

// Keep unit tests independent from the deployment's real storage credentials.
// Supabase-specific tests opt into the adapter explicitly in their own fixtures.
const { spawnSync } = require('node:child_process');

const result = spawnSync(process.execPath, ['--test'], {
  stdio: 'inherit',
  env: {
    ...process.env,
    STORAGE_DRIVER: 'local',
    SUPABASE_REMOTE_PRIMARY: 'false',
    SUPABASE_ALLOW_EMPTY_BOOTSTRAP: 'false',
    SUPABASE_URL: '',
    SUPABASE_SERVICE_ROLE_KEY: ''
  }
});

if (result.error) {
  console.error('Could not start the Node.js test runner:', result.error.message);
  process.exitCode = 1;
} else {
  process.exitCode = Number.isInteger(result.status) ? result.status : 1;
}
