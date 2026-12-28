# vite-plugin-upload

Upload Vite build artifacts to FTP or Aliyun OSS.

## Installation

Use Node.js 22.22.2+ on the 22.x line, 24.15.0+ on the 24.x line, or 26+.

```bash
pnpm add vite-plugin-upload -D
```

## Quick Start

Use environment variables to control deployment. Keep uploads disabled during normal local builds.

```ts
// vite.config.ts
import { defineConfig } from 'vite'
import { vitePluginDeployFtp, vitePluginDeployOss } from 'vite-plugin-upload'

export default defineConfig({
  plugins: [
    vitePluginDeployOss({
      open: process.env.DEPLOY_OSS === '1',
      failOnError: true,
      accessKeyId: process.env.OSS_ACCESS_KEY_ID || '',
      accessKeySecret: process.env.OSS_ACCESS_KEY_SECRET || '',
      bucket: process.env.OSS_BUCKET || '',
      region: process.env.OSS_REGION || '',
      uploadDir: 'H5/demo/prod',
      configBase: 'https://example.com/H5/demo/prod/',
      manifest: {
        run: './index.html',
      },
    }),

    vitePluginDeployFtp({
      open: process.env.DEPLOY_FTP === '1',
      autoUpload: true,
      failOnError: true,
      host: process.env.FTP_HOST,
      port: +(process.env.FTP_PORT || 21),
      user: process.env.FTP_USER,
      password: process.env.FTP_PASSWORD,
      uploadPath: process.env.FTP_PATH || '/public_html',
      alias: process.env.FTP_ALIAS,
      singleBack: true,
      singleBackFiles: ['index.html'],
    }),
  ],
})
```

You can also use a combined entry:

```ts
import { vitePluginUpload } from 'vite-plugin-upload'

export default {
  plugins: [
    vitePluginUpload({
      oss: {
        open: process.env.DEPLOY_OSS === '1',
        accessKeyId: process.env.OSS_ACCESS_KEY_ID || '',
        accessKeySecret: process.env.OSS_ACCESS_KEY_SECRET || '',
        bucket: process.env.OSS_BUCKET || '',
        region: process.env.OSS_REGION || '',
        uploadDir: 'H5/demo/prod',
      },
      ftp: {
        open: process.env.DEPLOY_FTP === '1',
        host: process.env.FTP_HOST,
        user: process.env.FTP_USER,
        password: process.env.FTP_PASSWORD,
        uploadPath: '/public_html',
      },
    }),
  ],
}
```

## Direct API

Upload an already-built directory without running Vite.

```ts
import { deployFtp, deployOss } from 'vite-plugin-upload'

await deployFtp({
  host: process.env.FTP_HOST,
  port: +(process.env.FTP_PORT || 21),
  user: process.env.FTP_USER,
  password: process.env.FTP_PASSWORD,
  alias: process.env.FTP_ALIAS,
  outDir: 'dist',
  uploadPath: '/public_html',
  autoUpload: true,
})

await deployOss({
  accessKeyId: process.env.OSS_ACCESS_KEY_ID || '',
  accessKeySecret: process.env.OSS_ACCESS_KEY_SECRET || '',
  bucket: process.env.OSS_BUCKET || '',
  region: process.env.OSS_REGION || '',
  outDir: 'dist',
  uploadDir: 'H5/demo/prod',
})
```

## Direct CLI

Create FTP config:

```js
// deploy-ftp.config.mjs
import { defineDeployFtpConfig } from 'vite-plugin-upload'

export default defineDeployFtpConfig({
  host: process.env.FTP_HOST,
  port: +(process.env.FTP_PORT || 21),
  user: process.env.FTP_USER,
  password: process.env.FTP_PASSWORD,
  outDir: 'dist',
  uploadPath: '/public_html',
  autoUpload: true,
})
```

Create OSS config:

```js
// deploy-oss.config.mjs
import { defineDeployOssConfig } from 'vite-plugin-upload'

export default defineDeployOssConfig({
  accessKeyId: process.env.OSS_ACCESS_KEY_ID || '',
  accessKeySecret: process.env.OSS_ACCESS_KEY_SECRET || '',
  bucket: process.env.OSS_BUCKET || '',
  region: process.env.OSS_REGION || '',
  outDir: 'dist',
  uploadDir: 'H5/demo/prod',
  manifest: true,
})
```

Run:

```bash
deploy-ftp --config deploy-ftp.config.mjs
deploy-oss --config deploy-oss.config.mjs
```

## Incremental uploads

FTP and OSS skip unchanged files by default when deployment is enabled. The Vite
plugins still require `open: true`. To force a full upload, set `incremental: false`
in the configuration or pass `--no-incremental` to either CLI. Use `--incremental`
to override a disabled setting. Neither mode deletes obsolete remote files.

- **OSS** stores the content MD5 in `x-oss-meta-vite-md5` on each object, including
  multipart uploads. Up to 16 concurrent HEAD requests compare digests, sizes
  and cache policies independently of upload `concurrency`. Transient query
  failures are retried within `retryTimes`. A failed query only falls back to
  uploading that object, subject to `overwrite`. Previously uploaded objects without this
  metadata need one full upload. Public manifests always include the complete
  filtered resource set. Unchanged manifests keep their shared version, and
  local copies are still generated. `autoDelete` keeps skipped local files.
- **FTP** reserves `.vite-upload.json` at each destination root. This file stores
  fingerprints of relative paths and content, without credentials or a plain
  list of file names. Allow the account to read and write it and list deployed
  directories. Every deployment checks the destination listing, including
  forced uploads. A failed listing or an unrecognized state file stops that
  target before any file is uploaded. A SIZE error alone cannot establish
  that a state file is missing.
  Missing files, size changes and files with a reliable timestamp newer than
  the snapshot are re-uploaded. Missing or recognizably truncated snapshots trigger a full
  upload. A zero-byte snapshot also triggers a full upload when both the directory
  listing and the download confirm it is empty. A previous snapshot is invalidated
  before overwrites, even for forced uploads. Only successful incremental
  deployments commit a new snapshot.
  Unchanged files need no selected-file backup.
- In a combined `vitePluginUpload()` deployment, FTP can reuse MD5 values
  computed by OSS for unchanged files within that build. The plugin compares
  file identity, size and timestamps before reuse. No cache is written to disk.
- Keep each target under a single writer and serialize deployments, including CI.
  Same-size edits outside the plugin can escape FTP detection. Force a full
  upload after external changes. Keep local build files stable during deployment.
- `uploadedBytes` counts successful file transfers, excluding skipped files,
  FTP backups and FTP state traffic. FTP reports `skippedCount` per target and
  overall. OSS marks unchanged results with `skipped: true` and `success: true`.

## FTP Configuration

The configuration tables show Vite plugin defaults. Both direct APIs and both CLI commands default to `open: true`. Pass `open: false` in their configuration to disable deployment.

| Option            | Default          | Description                                                               |
| :---------------- | :--------------- | :------------------------------------------------------------------------ |
| `open`            | `false`          | Enable FTP upload. Use environment variables to avoid accidental uploads. |
| `incremental`     | `true`           | Skip unchanged files using the FTP destination snapshot. |
| `uploadPath`      | -                | FTP destination path. Supports `string` or `string[]`.                    |
| `outDir`          | `'dist'`         | Local directory for CLI or direct API upload. |
| `host`            | -                | FTP host address.                                                         |
| `port`            | `21`             | FTP port.                                                                 |
| `user`            | -                | FTP username.                                                             |
| `password`        | -                | FTP password.                                                             |
| `alias`           | -                | Public URL used in terminal output.                                       |
| `secure`          | `false`          | Enable FTPS. Use `true` or `'implicit'` when the server requires it.       |
| `autoUpload`      | `false`          | Run without interactive prompts; selected-file backup remains enabled when configured. |
| `singleBack`      | `false`          | Back up selected files before upload.                                     |
| `singleBackFiles` | `['index.html']` | Files to back up when `singleBack` is enabled.                            |
| `showBackFile`    | `false`          | Print the backup file list. |
| `maxRetries`      | `3`              | Maximum attempts per connection or transfer, including the first attempt. |
| `retryDelay`      | `1000`           | Base retry delay in milliseconds, multiplied by the retry number. |
| `ftps`            | -                | Multiple FTP server configs.                                              |
| `defaultFtp`      | -                | Default FTP config name. Must identify one server.                        |
| `transferMode`    | `'auto'`         | FTP upload behavior. Choose `'auto'`, `'stable'` or `'direct'`. |
| `concurrency`     | `4`              | Number of simultaneous uploads.                                           |
| `failOnError`     | `true`           | Fail the build when upload fails.                                         |
| `debug`           | `false`          | Print debug timing.                                                       |
| `fancy`           | `true`           | Show styled terminal output.                                              |
| `showUploadedFiles` | `false`        | Print successfully uploaded file list.                                     |

### FTP transfer modes

- `auto` uploads each file under a temporary name in the same directory, checks
  the remote byte count with `SIZE`, then renames it into place. This also covers
  backups and the incremental snapshot. After a data connection reset, timeout
  or size mismatch, retries and subsequent writes to that destination run one at
  a time with pacing. Transfers already in flight can finish.
- `stable` starts with one worker and paced transfers. Use this on connections
  that frequently report `ECONNRESET (data socket)`. Set `transferMode: 'stable'`
  in the Vite plugin or API options, or pass `--transferMode stable` on the CLI.
- `direct` writes straight to the destination for servers that cannot use
  `SIZE` or replace a file with `RNFR`/`RNTO`. An interruption can truncate the
  live file. The plugin never switches to this mode automatically.

A rename protects one file at a time. Earlier successful replacements remain
in place if a later upload fails. A lost connection can leave a temporary
`vite-*.part` file when retries run out.

## OSS Configuration

| Option            | Default           | Description                                                               |
| :---------------- | :---------------- | :------------------------------------------------------------------------ |
| `open`            | `false`           | Enable OSS upload. Use environment variables to avoid accidental uploads. |
| `incremental`     | `true`            | Skip unchanged files using OSS object metadata. |
| `accessKeyId`     | -                 | OSS access key ID.                                                        |
| `accessKeySecret` | -                 | OSS access key secret.                                                    |
| `bucket`          | -                 | OSS bucket name.                                                          |
| `region`          | -                 | OSS region, e.g. `oss-cn-beijing`.                                        |
| `outDir`          | `'dist'`          | Local directory for CLI or direct API upload.                             |
| `concurrency`     | `5`               | Number of simultaneous file uploads.                                      |
| `retryTimes`      | `3`               | Maximum attempts per file, including the first attempt. |
| `noCache`         | `false`           | Send no-cache headers for all resources. HTML always uses no-cache. |
| `multipartThreshold` | `10485760`     | Use multipart upload at or above this file size in bytes.                 |
| `partSize`        | `1048576`         | Multipart part size in bytes; integer >= 102400.                          |
| `multipartConcurrency` | `min(concurrency, 4)` | Concurrent parts per multipart file, configured independently of file concurrency. |
| `uploadDir`       | -                 | Target directory in OSS.                                                  |
| `configBase`      | -                 | Updates Vite asset base and manifest URLs.                                |
| `alias`           | -                 | URL alias used by manifest.                                               |
| `skip`            | `'**/index.html'` without manifests, `[]` with manifests | Glob or array of globs relative to `outDir`. Use `[]` to disable filtering. |
| `overwrite`       | `true`            | Whether to overwrite existing OSS files.                                  |
| `autoDelete`      | `false`           | Delete local files after successful upload.                               |
| `manifest`        | `false`           | Generate manifests and configured entry pages in Vite builds. Upload them when `open` is enabled. |
| `failOnError`     | `true`            | Fail the build when upload fails.                                         |
| `debug`           | `false`           | Print debug timing.                                                       |
| `fancy`           | `true`            | Show styled terminal output.                                              |
| `showUploadedFiles` | `false`         | Print successfully uploaded file list.                                    |

## Important Behaviors

- In the Vite plugins, uploads and local manifest generation run only after files are written. In-memory builds (`build.write: false`) skip both.
- With one output directory, the plugin uses the directory Vite actually wrote. With several, it uses `build.outDir` if that directory was written and reports a configuration error otherwise.
- When `open: false`, upload credentials are not required. Vite still validates and generates configured local manifests.
- An enabled deployment fails when `outDir` is missing, unreadable, not a directory, or contains no files to upload.
- FTP supports multiple upload paths and multiple FTP server configs.
- FTP can back up remote files before uploading. If a timestamped backup already appears in the directory listing, the plugin adds a numeric suffix to preserve it. Concurrent deployments still need coordination.
- With FTP `autoUpload: true`, multiple valid servers require `defaultFtp`. A single valid server is selected automatically; full backup is skipped unless selected-file backup is explicitly enabled with `singleBack`.
- Missing selected backup files are skipped. A listing, download or backup upload error stops that target before application files are overwritten, including when `failOnError: false` returns a failed result.
- FTP scans and prepares local files once per deployment and reuses them for every target. Keep the output directory unchanged during deployment.
- FTP and OSS upload resources first, then HTML only if all resources succeeded; OSS uploads its manifest last. This ordering reduces partial-release risks but is not a complete atomic remote deployment.
- In `vitePluginUpload()` with both uploads enabled, OSS `autoDelete` runs only after both deployments succeed. FTP failure or cancellation preserves the local OSS files.
- OSS multipart retries resume from the latest checkpoint in the current deployment. Restarting the process starts a new upload.
- Enabling OSS manifests keeps local files and disables only the default `**/index.html` exclusion. Explicit `skip` patterns apply to uploaded resources and to the resource lists in both local and remote manifests. For example, `skip: ['**/*.map', 'private/']` keeps source maps and private files out of both.
- The manifest files themselves are still generated. If `skip` excludes every resource, a mapped `html` page, a `generateHtml` page, or its redirect target, manifest preparation fails before uploading.
- For a single manifest configured with `true` or an object, omitting `html` and `generateHtml` adds its public URL to each HTML entry processed by Vite during deployment.
- Manifest HTML injection requires an absolute HTTP(S) `configBase`, or an absolute HTTP(S) `alias` combined with `uploadDir`.
- OSS manifest file names must be relative paths inside `outDir` and cannot contain `.` or `..` path segments.
- Manifest and mapped HTML output paths must not traverse symbolic links below `outDir` or overwrite hard-linked files.
- Both uploaders can read linked resources outside the output directory. Only deploy trusted output trees. Standalone OSS `autoDelete` runs after the upload batch and does not descend into linked directories. It keeps failed and unchanged files and removes newly uploaded ones, even when another file fails.
- The OSS upload summary prints each manifest's full URL. `deployOss()` returns those URLs in `manifestUrls` and the first URL in `manifestUrl`.
- With an FTP `alias`, the FTP summary lists successfully deployed HTML pages, including unchanged ones. If the upload contains pages with manifest meta tags, the summary lists those pages. It displays `index.html` as its directory URL.
- OSS `manifest: { run: './index.html' }` writes a runnable entry to the manifest. `run` supports `string` or `string[]`.
- OSS `configBase` changes Vite output paths and manifest URLs.
- Query parameters and fragments in OSS `configBase` are appended after the file path in manifest URLs. Vite uses the base address without the query or fragment for built assets.
- The package only supports ESM import syntax.

### Multiple Electron entry points

Pass an array to `manifest` when different devices need different startup pages. In a Vite build, the first item defaults to `html: 'index.html'` when both `html` and `generateHtml` are omitted. Use `html` for a Vite HTML entry or an HTML file copied from `public`. Use `generateHtml` to have the uploader create the HTML file inside `outDir`. The uploader validates all mapped pages before writing any changes, then sets one `vite-plugin-upload-manifest` meta tag in each mapped page. All manifests share the same version and resource list.

```ts
manifest: [
  { fileName: 'oss-manifest.json', run: './index.html' },
  { fileName: 'oss-manifest-screen.json', generateHtml: 'dp/index.html', run: './index.html#/screen' },
],
```

In Electron, use the public URL of the device's HTML entry or its manifest. In a browser, the generated page redirects to the first `run` entry and preserves its query and fragment. If `run` is empty, the generated page redirects to `index.html`. The redirect must point to an existing output file. `generateHtml` replaces only pages previously generated by the plugin.

With `open: false`, a Vite build still generates the configured files locally. Local manifests use relative resource URLs. HTML entries configured with `html` or `generateHtml` link to their manifests relative to the HTML file.

## TypeScript migration

The FTP entry no longer exports the legacy `UploadTask` and `UploadTaskGroup` types. Use `DeployFtpResult` for deployment results and `DeployTargetResult` for per-target summaries. The OSS entry still exports its own `UploadTask` type.

## Local Test Methods

Install dependencies first:

```bash
pnpm install
```

Basic checks:

```bash
pnpm typecheck
pnpm test:run
```

Tests use Vitest 5. Unit tests live alongside source files
in `src/**/*.test.ts`; integration tests live in `tests/**/*.test.ts` and exercise
local filesystem workflows with mocked OSS/FTP clients (no remote uploads).

- `pnpm test`: watch mode for all tests.
- `pnpm test:run`: run all tests once (also used by CI).
- `pnpm test:unit`: run source-adjacent unit tests.
- `pnpm test:integration`: run integration tests.
- `pnpm typecheck`: check production code, tests, and Vitest configuration.

The suite includes generated regression tests and validates the built package entry points. See [HANDOFF.MD](HANDOFF.MD) for the FTP benchmark and the behavior audit.

For a playground build without uploads, leave `DEPLOY_FTP`, `DEPLOY_OSS` and `DEPLOY_ALL` unset or set them to `0`.

```bash
pnpm build:test
```

FTP upload tests:

```bash
pnpm build:test:ftp
pnpm build:test:ftp-debug
pnpm deploy:test:ftp:api
pnpm deploy:test:ftp:cli
```

FTP test environment variables:

```bash
zH5FtpHost=xxx
zH5FtpPort=21
zH5FtpUser=xxx
zH5FtpPassword=xxx
zH5FtpAlias=https://example.com
```

OSS upload tests:

```bash
pnpm build:test:oss
pnpm build:test:oss-debug
pnpm deploy:test:oss:api
pnpm deploy:test:oss:cli
```

OSS test environment variables:

```bash
zAccessKeyId=xxx
zAccessKeySecret=xxx
zBucket=xxx
zBucketAlias=https://example.com
```

The upload test commands will really upload files. Only run them after confirming the environment variables and target paths.
