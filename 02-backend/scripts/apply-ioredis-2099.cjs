'use strict';

/**
 * Deteris-R2D / OpenCrisis
 *
 * Backport temporaire pour ioredis 5.11.1.
 *
 * Upstream issue:
 * https://github.com/redis/ioredis/issues/2099
 *
 * Upstream pull request:
 * https://github.com/redis/ioredis/pull/2123
 *
 * Upstream commit:
 * f9a66bc0d9022bb21c479ef5580c65e544aa6629
 *
 * Upstream license: MIT.
 *
 * Remove this backport after qualification of
 * an upstream release containing the fix.
 *
 * No network access.
 * No external dependencies.
 * No runtime monkey patch.
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const {
  createRequire,
} = require('node:module');

const EXPECTED_VERSION = '5.11.1';

const ORIGINAL_SHA =
  '6249ca8246dcc8c6ea8a0d64440622da09d2d2eb1efa81031a26469d253e08fd';

const PATCHED_SHA =
  '0f3bd27078406564efb071161529374e7a16599cda0c7d202510a3124f2d4404';

const ANCHOR =
  `.finally(() => {
            if (!self.options.enableReadyCheck) {`;

const REPLACEMENT =
  `.finally(() => {
            if (connectionEpoch !== self.connectionEpoch ||
                self.status !== "connect") {
                return;
            }

            if (!self.options.enableReadyCheck) {`;

function sha256(value) {
  return crypto
    .createHash('sha256')
    .update(value)
    .digest('hex');
}

function fail(code) {
  throw new Error(code);
}

function requireRegularFile(filename) {
  const stat = fs.lstatSync(filename);

  if (!stat.isFile() || stat.isSymbolicLink()) {
    fail('INVALID_FILE_TYPE');
  }

  return stat;
}

function patchPackage(
  packageDir,
  options = {},
) {
  const checkOnly = options.checkOnly === true;

  const root = path.resolve(packageDir);

  const rootStat = fs.lstatSync(root);

  if (
    !rootStat.isDirectory() ||
    rootStat.isSymbolicLink()
  ) {
    fail('INVALID_PACKAGE_DIRECTORY');
  }

  const metadataFile = path.join(
    root,
    'package.json',
  );

  requireRegularFile(metadataFile);

  const metadata = JSON.parse(
    fs.readFileSync(
      metadataFile,
      'utf8',
    ),
  );

  if (metadata.name !== 'ioredis') {
    fail('UNEXPECTED_PACKAGE');
  }

  if (metadata.version !== EXPECTED_VERSION) {
    fail('UNSUPPORTED_VERSION');
  }

  const filename = path.join(
    root,
    'built',
    'redis',
    'event_handler.js',
  );

  const stat = requireRegularFile(filename);

  // Refuser les redirections par liens symboliques,
  // y compris dans les repertoires intermediaires.
  if (
    fs.realpathSync(filename) !== filename ||
    fs.realpathSync(root) !== root
  ) {
    fail('UNEXPECTED_REAL_PATH');
  }

  const original = fs.readFileSync(filename);

  const currentSha = sha256(original);

  if (currentSha === PATCHED_SHA) {
    return Object.freeze({
      status: 'already-patched',
      sha256: currentSha,
    });
  }

  if (currentSha !== ORIGINAL_SHA) {
    fail('UNKNOWN_SOURCE_HASH');
  }

  if (checkOnly) {
    fail('PATCH_REQUIRED');
  }

  const text = original.toString('utf8');

  if (
    text.split(ANCHOR).length - 1 !== 1
  ) {
    fail('PATCH_ANCHOR_MISMATCH');
  }

  if (
    !text.includes(
      'const { connectionEpoch } = self;',
    )
  ) {
    fail('CONNECTION_EPOCH_MISSING');
  }

  const patched = Buffer.from(
    text.replace(
      ANCHOR,
      REPLACEMENT,
    ),
    'utf8',
  );

  if (sha256(patched) !== PATCHED_SHA) {
    fail('UNEXPECTED_PATCHED_HASH');
  }

  // Ecriture atomique dans le meme repertoire.
  // Une erreur avant rename laisse le fichier
  // original intact.

  const temporary = path.join(
    path.dirname(filename),
    '.deteris-ioredis-2099-'
      + crypto.randomBytes(12).toString('hex')
      + '.tmp',
  );

  let fd;

  let ownsTemporary = false;

  try {
    fd = fs.openSync(
      temporary,
      'wx',
      stat.mode & 0o777,
    );

    ownsTemporary = true;

    fs.writeFileSync(
      fd,
      patched,
    );

    fs.fchmodSync(
      fd,
      stat.mode & 0o777,
    );

    fs.fsyncSync(fd);

    fs.closeSync(fd);

    fd = undefined;

    if (
      sha256(
        fs.readFileSync(temporary),
      ) !== PATCHED_SHA
    ) {
      fail('TEMPORARY_HASH_MISMATCH');
    }

    requireRegularFile(filename);

    if (
      sha256(
        fs.readFileSync(filename),
      ) !== ORIGINAL_SHA
    ) {
      fail('SOURCE_CHANGED_DURING_PATCH');
    }

    fs.renameSync(
      temporary,
      filename,
    );

    ownsTemporary = false;

    if (
      sha256(
        fs.readFileSync(filename),
      ) !== PATCHED_SHA
    ) {
      fail('FINAL_HASH_MISMATCH');
    }

    return Object.freeze({
      status: 'patched',
      sha256: PATCHED_SHA,
    });

  } finally {
    if (fd !== undefined) {
      fs.closeSync(fd);
    }

    if (ownsTemporary) {
      fs.rmSync(
        temporary,
        { force: true },
      );
    }
  }
}

function resolveInstalledPackage() {
  const backendRequire = createRequire(
    path.join(
      __dirname,
      '..',
      'package.json',
    ),
  );

  const direct = backendRequire.resolve(
    'ioredis/package.json',
  );

  const graphql = backendRequire.resolve(
    'graphql-redis-subscriptions',
  );

  const indirect = backendRequire.resolve(
    'ioredis/package.json',
    {
      paths: [
        path.dirname(graphql),
      ],
    },
  );

  if (
    fs.realpathSync(direct) !==
    fs.realpathSync(indirect)
  ) {
    fail('MULTIPLE_IOREDIS_INSTALLATIONS');
  }

  return path.dirname(direct);
}

function main() {
  const args = process.argv.slice(2);

  if (
    args.length > 1 ||
    (
      args.length === 1 &&
      args[0] !== '--check'
    )
  ) {
    fail('INVALID_ARGUMENTS');
  }

  const result = patchPackage(
    resolveInstalledPackage(),
    {
      checkOnly: args[0] === '--check',
    },
  );

  console.log(
    '[ioredis-2099] ' + result.status,
  );

  console.log(
    '[ioredis-2099] SHA256: '
      + result.sha256,
  );
}

module.exports = Object.freeze({
  patchPackage,
  EXPECTED_VERSION,
  ORIGINAL_SHA,
  PATCHED_SHA,
});

if (require.main === module) {
  try {
    main();
  } catch {
    // Ne jamais afficher une exception brute
    // ou un chemin de configuration sensible.
    console.error(
      '[ioredis-2099] validation failed',
    );

    process.exitCode = 1;
  }
}
