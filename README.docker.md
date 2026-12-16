# Running Acquisitions with Docker + Neon

This app connects to Postgres through [Neon](https://neon.com). Locally, it talks to **Neon Local**, a Docker proxy that spins up a real, ephemeral Neon branch for you. In production, it talks straight to your **Neon Cloud** database. The application code is the same in both; only the `DATABASE_URL` it gets changes.

## How the two environments differ

|                   | Development                                                                                          | Production                                                                          |
| ----------------- | ---------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| How it runs       | `docker-compose.dev.yml`                                                                             | `docker run` on EC2, started by `deploy-app` (see [README.md](README.md#cicd))      |
| Dockerfile target | `development` (hot reload via `node --watch`)                                                        | `production` (app code and production dependencies only, non-root user)             |
| Database          | Neon Local proxy container, creates/destroys an ephemeral branch each run                            | Your real Neon Cloud database, connected directly                                   |
| `DATABASE_URL`    | Fixed local value, hardcoded in `docker-compose.dev.yml` (`postgres://neon:npg@neon-local:5432/...`) | Your Neon connection string, stored in SSM Parameter Store                          |
| Env file          | `.env.development`                                                                                   | `/etc/acquisitions.env` on the server, written by `deploy-app` from Parameter Store |

---

## 1. Development: running locally with Neon Local

### Prerequisites

- Docker and Docker Compose installed
- Node.js 22 and npm, with dependencies installed (`npm install`), because migrations run on your host
- A Neon account and project ([console.neon.tech](https://console.neon.tech))
- Your Neon **API key** (Account Settings → API Keys) and **Project ID** (Project Settings → General)
- An Arcjet key
- On Windows, npm set to run scripts in Git Bash, because `npm run dev:docker` runs a bash script (see [Prerequisites in README.md](README.md#prerequisites))

### Setup

1. Create `.env.development` from the template (it's git-ignored):

   ```bash
   cp .env.example .env.development
   ```

   Open `.env.development` and set these. The three Neon values aren't in the template, so add them:

   ```
   NEON_API_KEY=your_api_key_here
   NEON_PROJECT_ID=your_project_id_here
   PARENT_BRANCH_ID=your_staging_branch_id_here
   ARCJET_KEY=your_arcjet_key_here
   ```

   You don't need to set `DATABASE_URL` here. `docker-compose.dev.yml` points it at the Neon Local container, and its value overrides anything in this file.

   Also create `.env` with `DATABASE_URL` set to your **staging** branch's connection string. It is only used on your host: by the migrations in step 2, and by the tests, which need it set but never connect to it.

2. Start everything:

   ```bash
   npm run dev:docker
   ```

   This runs `scripts/dev-setup.sh`. It first applies migrations **on your host** with `npm run db:migrate`, against the staging branch in `.env`, and then runs `docker compose -f docker-compose.dev.yml up --build --watch`, which starts two containers. If the migration fails, the script stops there and starts nothing.
   - **`neon-local`**: connects to your Neon project using the API key, creates a brand-new ephemeral branch off `PARENT_BRANCH_ID` (staging, so it already has the schema that was just migrated), and exposes a Postgres endpoint on `localhost:5432`.
   - **`app`**: your Express app, built from the Dockerfile's `development` stage, running `npm run dev` (`node --watch`). `--watch` turns on [Compose Watch](https://docs.docker.com/compose/how-tos/file-watch/): Compose watches `src/` on your host and copies every change into the container, where `node --watch` restarts the app. When `package.json` or `package-lock.json` changes, for example after `npm install <package>` on your host, Compose rebuilds the image and replaces the container instead.

   Compose Watch is used instead of a bind mount because Linux containers only get file change events for files stored in a Linux filesystem. On Windows, with the project on a Windows drive, a bind-mounted file changes in the container but `node --watch` is never told, so the app doesn't reload.

3. The app is now at **http://localhost:3000**. The database is a fresh, isolated Neon branch, so nothing you do to it touches staging or production.

4. To change the schema, generate a migration on your host and restart:

   ```bash
   npm run db:generate
   npm run dev:docker
   ```

   `dev-setup.sh` migrates staging first and Neon Local then branches from it, so the new dev branch includes the change. Migrations are not run inside the container, and they never target the short-lived dev branch.

### Stopping

```bash
docker compose -f docker-compose.dev.yml down
```

Because `DELETE_BRANCH` defaults to `true`, the ephemeral Neon branch created for this session is deleted automatically when `neon-local` stops. Next time you run `up`, you get a clean branch again. To keep a branch between runs (for example, to debug something), add `DELETE_BRANCH=false` to `.env.development`, which the `neon-local` container reads.

### Why the database client has a dev-only branch

`src/config/database.js` checks `NODE_ENV`. In development, it points the Neon serverless driver at the Neon Local proxy with `neonConfig.fetchEndpoint`. The driver normally sends queries over HTTPS to Neon Cloud's address (`https://<host>/sql`), while Neon Local listens on plain HTTP at `http://neon-local:5432/sql` (it doesn't support the driver's WebSocket mode). In production none of that runs, and the driver connects to Neon Cloud exactly as it would by default.

Migrations don't need any of this. `drizzle-kit` reads the root `drizzle.config.js`, which loads `.env` with `dotenv/config` and passes `DATABASE_URL` straight through. It has no `NODE_ENV` checks and no Neon Local settings, because migrations always run against a Neon Cloud branch: staging from your host in development, production from the deploy job in CI. A `DATABASE_URL` already set in the environment takes precedence over `.env`, which is how the deploy job points it at production.

---

## 2. Production: deployed by the pipeline

Production isn't started from your machine. Merging to `main` runs the Build and Deploy workflow, which tests and builds the image, waits for approval, migrates the production database and then runs the new image on EC2. The steps are in the [CI/CD section of README.md](README.md#cicd).

The production values (`DATABASE_URL`, `JWT_SECRET`, `ARCJET_KEY`) live in SSM Parameter Store under `/acquisitions/prod`, never in a file in the repo or on your machine. On every deploy, the `deploy-app` script on the server reads them into a new file readable only by root. If the image or any value changed, it moves that file to `/etc/acquisitions.env` and starts the container with `--env-file`, then removes images no container uses so old ones don't fill the disk. If neither changed, it leaves the running container alone.

`JWT_SECRET` is required: with `NODE_ENV=production`, the app refuses to start without it.

---

## 3. How `DATABASE_URL` actually switches

Nothing in the application code hardcodes which database to use. It always just reads `process.env.DATABASE_URL`. What changes is **where that value comes from**:

- **Dev:** `docker-compose.dev.yml` sets `DATABASE_URL` directly in its `environment:` block, pointing at the `neon-local` service by its Compose service name. This value is fixed and not secret: Neon Local accepts that `neon:npg` login for any local session.
- **Prod:** `DATABASE_URL` comes from SSM Parameter Store. `deploy-app` writes it into an env file on the server, and the deploy job fetches it separately to run migrations.

`.env` and `.env.development` are both gitignored. The dev one has little that's truly secret, but it's a good habit to keep all env files out of version control.

---

## 4. File reference

| File                     | Purpose                                                                                                                                          |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `Dockerfile`             | Multi-stage build: `development` (hot reload, full deps) and `production` (only the app code and production deps, non-root, healthcheck) targets |
| `docker-compose.dev.yml` | Runs `app` (dev target) + `neon-local` proxy, creates ephemeral branches, syncs code changes into `app` (Compose Watch)                          |
| `.env.development`       | Dev env vars: Neon Local/API credentials, no `DATABASE_URL` (set in compose instead)                                                             |
| `.dockerignore`          | Keeps `node_modules`, `.git`, `.env*`, logs, `infra/`, `.github/`, Trivy's CI cache and report, etc. out of the build context                    |

---

## Notes / things to double-check

- **Rotate any credentials that were ever committed or shared in plaintext.** If your `.env` has ever had real values in a shared archive, repo, or chat, treat them as compromised and regenerate them in the Neon and Arcjet consoles.
- **Neon Local image/version**: this setup uses `neondatabase/neon_local:latest`. For anything beyond local dev, pin to a specific tag instead of `latest` so builds are reproducible.
- **bcrypt on Alpine**: bcrypt 6 ships prebuilt binaries for both glibc and Alpine's musl C library, so it loads in the Alpine image without compiling anything and without `libc6-compat` (a glibc compatibility layer for Alpine). If you ever see "shared library" errors from a native module, check whether it has a musl build.
- Full Neon Local reference: <https://neon.com/docs/local/neon-local>
