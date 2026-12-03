// CLI entry for sealing and unsealing the vexto-tts identity token passed from deploy to smoke.
// Usage:
//   node scripts/smoke-token.ts seal    reads plaintext token from stdin, writes sealed base64url
//   node scripts/smoke-token.ts unseal  reads SEALED_TTS_ID_TOKEN from env, writes plaintext token
// Both modes read S3_SECRET_ACCESS_KEY, GITHUB_REPOSITORY, GITHUB_RUN_ID and TARGET from env.
import { sealSmokeToken, unsealSmokeToken, type SmokeTokenContext } from './lib/smoke-token.ts';

function readRequiredEnv(name: string) {
  const value = process.env[name];
  if (!value || value.trim().length === 0) {
    throw new Error(`Missing required environment variable ${name}.`);
  }
  return value;
}

function readContext(): SmokeTokenContext {
  return {
    repository: readRequiredEnv('GITHUB_REPOSITORY'),
    runId: readRequiredEnv('GITHUB_RUN_ID'),
    target: readRequiredEnv('TARGET'),
  };
}

async function readStdin() {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
  }
  return Buffer.concat(chunks)
    .toString('utf8')
    .replace(/\r?\n$/, '');
}

const args = process.argv.slice(2);
const mode = args.length === 1 ? args[0] : undefined;

if (mode !== 'seal' && mode !== 'unseal') {
  console.error('Usage: node scripts/smoke-token.ts <seal|unseal>');
  process.exit(2);
}

try {
  const keyMaterial = readRequiredEnv('S3_SECRET_ACCESS_KEY');
  const context = readContext();

  if (mode === 'seal') {
    const token = await readStdin();
    const sealed = sealSmokeToken(token, keyMaterial, context);
    process.stdout.write(sealed);
  } else {
    const sealed = readRequiredEnv('SEALED_TTS_ID_TOKEN');
    const token = unsealSmokeToken(sealed, keyMaterial, context);
    process.stdout.write(token);
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Smoke token operation failed.');
  process.exitCode = 1;
}
