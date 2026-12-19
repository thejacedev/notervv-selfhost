import { defineRailway, project, service, volume } from 'railway/iac';

export default defineRailway(ctx => {
  const data = volume('vault-data', { sizeMB: 1024 });
  const api = service('notervv', {
    build: { builder: 'DOCKERFILE', dockerfilePath: 'Dockerfile' },
    healthcheck: '/healthz',
    healthcheckTimeout: 30,
    env: {
      DEVICE_HASHES: ctx.shared.DEVICE_HASHES,
      DATA_DIR: '/data',
      MAX_STORAGE_BYTES: '750000000',
      HISTORY_DAYS: '30',
      HISTORY_REVISIONS: '20',
    },
    volumeMounts: { '/data': { ...data, backupSchedules: ['DAILY'] } },
  });
  return project('notervv-selfhost', { resources: [api, data] });
});
