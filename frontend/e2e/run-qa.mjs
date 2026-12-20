import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FRONTEND_DIR = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(FRONTEND_DIR, '..');
const COMPOSE_FILE = path.join(REPO_ROOT, 'compose.yaml');

const project = `dogear_qa_${crypto.randomBytes(6).toString('hex')}`;
const dbPassword = crypto.randomBytes(32).toString('hex');
const secretKey = crypto.randomBytes(32).toString('hex');
const userEmail = `qa-user-${crypto.randomBytes(4).toString('hex')}@example.org`;
const otherEmail = `qa-other-${crypto.randomBytes(4).toString('hex')}@example.org`;
const qaPassword = `Dogear-QA-${crypto.randomBytes(12).toString('base64url')}!`;

const composeEnv = {
  ...process.env,
  POSTGRES_PASSWORD: dbPassword,
  SECRET_KEY: secretKey,
  DOGEAR_PORT: '0',
};

function runCompose(args, input) {
  return execFileSync('docker', ['compose', '-p', project, '-f', COMPOSE_FILE, ...args], {
    cwd: REPO_ROOT,
    env: composeEnv,
    encoding: 'utf8',
    input,
    stdio: ['pipe', 'pipe', 'pipe'],
  }).trim();
}

function cleanup() {
  console.log(`\n[QA] Cleaning up isolated Compose project ${project}...`);
  const res = spawnSync(
    'docker',
    ['compose', '-p', project, '-f', COMPOSE_FILE, 'down', '-v', '--rmi', 'local'],
    {
      cwd: REPO_ROOT,
      env: composeEnv,
      stdio: 'inherit',
    },
  );
  if (res.status !== 0) {
    console.warn(`[QA] Cleanup returned non-zero status ${res.status}`);
  }
}

async function main() {
  console.log(`[QA] Starting isolated Docker Compose project ${project} (random port)...`);
  try {
    const upRes = spawnSync(
      'docker',
      ['compose', '-p', project, '-f', COMPOSE_FILE, 'up', '-d', '--build', '--wait'],
      {
        cwd: REPO_ROOT,
        env: composeEnv,
        stdio: 'inherit',
      },
    );
    if (upRes.status !== 0) {
      throw new Error(`docker compose up failed with exit code ${upRes.status}`);
    }

    runCompose(['exec', '-T', 'backend', 'alembic', 'upgrade', 'head']);

    for (const email of [userEmail, otherEmail]) {
      runCompose(
        [
          'exec',
          '-T',
          'backend',
          'python',
          '-m',
          'app.cli',
          'create-user',
          '--email',
          email,
          '--display-name',
          email.startsWith('qa-user-') ? 'QA Reader' : 'QA Other',
          '--password-stdin',
        ],
        `${qaPassword}\n`,
      );
    }

    const hostPortBinding = runCompose(['port', 'frontend', '80']);
    const baseUrl = hostPortBinding.startsWith('http')
      ? hostPortBinding
      : `http://${hostPortBinding}`;

    console.log(`[QA] Isolated stack ready at ${baseUrl}`);

    const pwArgs = ['playwright', 'test', ...process.argv.slice(2)];
    const pwRes = spawnSync('npx', pwArgs, {
      cwd: FRONTEND_DIR,
      env: {
        ...composeEnv,
        DOGEAR_QA_URL: baseUrl,
        DOGEAR_QA_PROJECT: project,
        DOGEAR_QA_USER_EMAIL: userEmail,
        DOGEAR_QA_OTHER_EMAIL: otherEmail,
        DOGEAR_QA_PASSWORD: qaPassword,
      },
      stdio: 'inherit',
    });

    process.exitCode = pwRes.status ?? 1;
  } finally {
    cleanup();
  }
}

await main().catch((err) => {
  console.error('[QA] Fatal error:', err);
  process.exitCode = 1;
});
