// tests/environment-manifest.spec.ts
//
// Captures the environment evidence on the Graviton host and writes it to
// test-evidence/<run-id>/manifest.json:
//   1. uname -m
//   2. docker image inspect <img> --format '{{.Os}}/{{.Architecture}}' for every Compose image
//   3. docker version, docker compose version, openssl version
//   4. all values -> test-evidence/<run-id>/manifest.json
//
// Run on the EC2 host, from the folder containing your Compose file:
//   npx playwright test tests/environment-manifest.spec.ts
// Optional env vars:
//   RUN_ID=build-1234      use your own run id (default: UTC timestamp)
//   COMPOSE_FILE=path.yml  use a Compose file other than the default
//   EXPECTED_ARCH=arm64    expected image architecture (default arm64)

import { test, expect } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

const RUN_ID =
  process.env.RUN_ID ?? new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
const EVIDENCE_DIR = path.join('test-evidence', RUN_ID);
const MANIFEST_PATH = path.join(EVIDENCE_DIR, 'manifest.json');
const EXPECTED_ARCH = process.env.EXPECTED_ARCH ?? 'arm64';

/** Runs a command without a shell and returns trimmed stdout. Throws with stderr on failure. */
function run(cmd: string, args: string[]): string {
  try {
    return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  } catch (err: any) {
    const stderr = err?.stderr?.toString().trim() ?? '';
    throw new Error(`Command failed: ${cmd} ${args.join(' ')}\n${stderr || err.message}`);
  }
}

type ImageEntry = { image: string; platform: string | null; error?: string };

type Manifest = {
  run_id: string;
  captured_at: string;
  host_arch: string;
  images: ImageEntry[];
  docker_version: { client: string; server: string };
  compose_version: string;
  openssl_version: string;
};

test.describe.configure({ mode: 'serial' });

test.describe('Graviton environment evidence', () => {
  const manifest: Partial<Manifest> = {
    run_id: RUN_ID,
    captured_at: new Date().toISOString(),
  };

  test('1. host architecture (uname -m)', () => {
    manifest.host_arch = run('uname', ['-m']);
    // Graviton reports aarch64
    expect(manifest.host_arch, 'Host is not ARM64/Graviton').toBe('aarch64');
  });

  test('2. every Compose image is linux/arm64', () => {
    const composeArgs = process.env.COMPOSE_FILE ? ['-f', process.env.COMPOSE_FILE] : [];
    const images = run('docker', ['compose', ...composeArgs, 'config', '--images'])
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean);

    expect(images.length, 'No images found in docker compose config').toBeGreaterThan(0);

    manifest.images = images.map((image): ImageEntry => {
      try {
        const platform = run('docker', [
          'image', 'inspect', image, '--format', '{{.Os}}/{{.Architecture}}',
        ]);
        return { image, platform };
      } catch (e: any) {
        return { image, platform: null, error: 'image not found locally (not pulled/loaded?)' };
      }
    });

    // Use soft assertions so every image is reported, not just the first failure
    for (const entry of manifest.images) {
      expect.soft(entry.error, `${entry.image}: ${entry.error}`).toBeUndefined();
      expect.soft(entry.platform, `${entry.image} has wrong platform`).toBe(`linux/${EXPECTED_ARCH}`);
    }
  });

  test('3. tool versions', () => {
    manifest.docker_version = {
      client: run('docker', ['version', '--format', '{{.Client.Version}}']),
      server: run('docker', ['version', '--format', '{{.Server.Version}}']),
    };
    manifest.compose_version = run('docker', ['compose', 'version', '--short']);
    manifest.openssl_version = run('openssl', ['version']);

    expect(manifest.docker_version.server).not.toBe('');
    // Compose v2 reports 2.x (sometimes prefixed with "v")
    expect(manifest.compose_version, 'Docker Compose v2 is required').toMatch(/^v?2\./);
    expect(manifest.openssl_version).toMatch(/OpenSSL|LibreSSL/);
  });

  test('4. write manifest.json', async ({}, testInfo) => {
    fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
    fs.writeFileSync(MANIFEST_PATH, JSON.stringify(manifest, null, 2) + '\n');

    // Check the file is valid JSON and complete
    const written = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8')) as Manifest;
    for (const key of [
      'run_id', 'host_arch', 'images', 'docker_version', 'compose_version', 'openssl_version',
    ] as const) {
      expect(written[key], `manifest.json is missing "${key}"`).toBeDefined();
    }

    // Also attach it to the Playwright HTML report
    await testInfo.attach('manifest.json', { path: MANIFEST_PATH, contentType: 'application/json' });
    console.log(`Evidence written to ${MANIFEST_PATH}`);
  });

  // Write whatever was collected even if an earlier step failed, so a failure still leaves evidence
  test.afterAll(() => {
    if (!fs.existsSync(MANIFEST_PATH)) {
      fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
      fs.writeFileSync(
        MANIFEST_PATH,
        JSON.stringify({ ...manifest, incomplete: true }, null, 2) + '\n',
      );
      console.log(`Partial evidence written to ${MANIFEST_PATH}`);
    }
  });
});