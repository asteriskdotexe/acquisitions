# Acquisitions API

A REST API for an acquisitions marketplace. Users list businesses for sale, other users make offers on them, and sellers accept or reject those offers. Accepting an offer marks the listing as sold and rejects the other open offers in a single transaction.

It runs on AWS at **https://acquisitions.duckdns.org** (`/health` shows it's up), deployed by a GitHub Actions pipeline onto infrastructure defined in Terraform.

## Architecture

```mermaid
flowchart LR
  dev[Developer] -->|pull request| gh[GitHub]
  gh -->|on PRs| checks[Tests, Lint, Security audit, Terraform plan]
  gh -->|merge to main| pipe[Build and Deploy]
  pipe -->|scan, then push image| hub[(Docker Hub)]
  pipe -->|migrations| neon[(Neon Postgres)]
  user[Browser] -->|HTTPS| caddy
  subgraph aws["AWS ap-south-1"]
    ssm[SSM Parameter Store]
    subgraph ec2["EC2 t3.micro"]
      caddy[Caddy: TLS, reverse proxy] --> app[App container]
    end
    cw[CloudWatch logs and alarms] --> sns[SNS email]
  end
  pipe -->|OIDC, then SSM Run Command| ec2
  hub -->|pull image| ec2
  ssm -->|secrets| ec2
  app --> neon
  app -->|logs| cw
  caddy -->|logs| cw
```

### How it fits together

**From code to production**

1. A pull request into `main` runs the tests, ESLint, Prettier and `npm audit`, plus a Terraform plan if `infra/` changed.
2. Merging it starts Build and Deploy. The checks run again on the merged code, then the image is built and scanned with Trivy, and pushed to Docker Hub only if the scan passes.
3. The deploy job waits for manual approval in the `production` environment.
4. Once approved, it logs into AWS through OIDC with the deploy role, so no AWS keys are stored in GitHub.
5. It runs the database migrations against production, reading `DATABASE_URL` from SSM Parameter Store.
6. It tells the instance to deploy the new image through SSM Run Command. The instance loads the app's secrets from Parameter Store, pulls the image and replaces the container, or leaves it running if it already has that image and the same secrets. After replacing it, the instance removes images no container uses, so old ones don't fill the disk.
7. It checks `/health`. If the deploy or the health check fails, it redeploys the image that was running before.

**A user request**

1. The browser connects over HTTPS to Caddy on the instance.
2. Caddy decrypts it and forwards it over a private Docker network to the app container, which isn't reachable from outside. Caddy adds the visitor's IP in `X-Forwarded-For`, and the app trusts exactly one proxy hop, so its logs show the real visitor IP.
3. The app reads and writes data in Neon Postgres.
4. The app's and Caddy's logs go to CloudWatch Logs. An error logged by the app, an error of Caddy's own (like a failed certificate renewal), or a failed instance status check triggers an alarm that sends an email through SNS.

## DevOps highlights

- **Infrastructure as code:** Terraform defines the VPC, subnet, internet gateway, security group, IAM roles, the EC2 instance, CloudWatch logging and alarms. State lives in a versioned, encrypted S3 bucket with S3-native locking. A separate `bootstrap` stack creates that bucket and the GitHub OIDC roles.
- **No long-lived AWS keys:** GitHub Actions logs into AWS through OIDC. The deploy role only works for jobs in the `production` environment of this repository, and the plan role only for its pull requests. The plan role is read-only and explicitly denied the app's secrets in Parameter Store.
- **CI/CD with an approval gate:** every pull request to `main` runs tests, ESLint, Prettier, a dependency audit and (for `infra/` changes) `terraform fmt`, `validate` and `plan`. Merging to `main` builds, scans and pushes the image, then waits for manual approval before deploying.
- **Automatic rollback:** before deploying, the pipeline records the running image by its registry digest. If the deploy or the health check fails, it puts that exact image back and checks health again.
- **Migrations in the pipeline:** Drizzle migrations run against production before the new container starts. If they fail, the old version keeps running.
- **HTTPS:** Caddy terminates TLS with a Let's Encrypt certificate it renews itself, and redirects HTTP to HTTPS. Caddy runs as a non-root user with every Linux capability dropped, since it's the container facing the internet. The app container has no published port, so only Caddy can reach it. On every boot the server points its DuckDNS name at its current public IP, so the domain follows the instance after a stop and start.
- **Secrets in SSM Parameter Store:** the server reads them at deploy time into a root-only env file. Nothing secret is in the repo, the image or Terraform state.
- **Hardened instance:** no SSH (managed through SSM Session Manager), IMDSv2 required with a hop limit of 1 so containers can't read the instance role's credentials, an encrypted root volume, and IAM policies scoped to single resources where possible.
- **Monitoring:** the app's and Caddy's logs go to CloudWatch Logs, each in its own log group, kept for 7 days. Alarms email through SNS when the app logs an error, Caddy logs an error of its own (like a failed certificate renewal), or the instance fails a status check. Expected client mistakes, like a wrong password, an expired token or a missing listing, are logged as warnings, so the app's alarm only fires for real problems. Caddy's errors for single requests it couldn't pass to the app, for example during a deploy, stay in its logs without an alarm.
- **Supply chain checks:** `npm audit` blocks deploys on high or critical vulnerabilities in production dependencies, and runs weekly. Trivy scans every image before it's pushed and fails the build on any high or critical finding that has a fix. The Trivy and `setup-terraform` actions are pinned by commit SHA and updated by hand, and Dependabot opens a monthly pull request for the other GitHub Actions.
- **Docker multi-stage build:** one Dockerfile with a `development` target (hot reload) and a `production` target that holds only the app's code (`src/`), its package files and its production dependencies, with no npm. Those files are owned by root, so the app can read them but not change them. The image starts the app with `node` directly, runs it as a non-root user, shuts down cleanly on `SIGTERM` and has a health check. On the server, the app container also runs with every Linux capability dropped and no way to gain new ones. The production image upgrades its Alpine system packages at build time, so a fix Alpine has released doesn't wait for a new Node base image.

## Tech stack

| Area                  | Tools                                                       |
| --------------------- | ----------------------------------------------------------- |
| Runtime and framework | Node.js (ES modules), Express 5                             |
| Database              | Neon Postgres, Drizzle ORM and drizzle-kit migrations       |
| Validation            | Zod                                                         |
| Auth                  | JWT stored in an httpOnly cookie, bcrypt password hashing   |
| Security              | Arcjet (shield, bot detection, rate limiting), Helmet, CORS |
| Logging               | Winston, Morgan                                             |
| Testing               | Jest, Supertest                                             |
| Delivery              | Docker (multi-stage image), Docker Compose, GitHub Actions  |
| Infrastructure        | Terraform, AWS (VPC, EC2, IAM, SSM, CloudWatch, SNS, S3)    |
| HTTPS                 | Caddy, Let's Encrypt, DuckDNS                               |
| Supply chain          | npm audit, Trivy                                            |

## Features

- **Auth and roles.** Sign up, sign in and sign out. The JWT is set as an httpOnly `token` cookie that expires after 15 minutes. Every new account gets the `user` role. A `role` sent at sign-up is ignored, so admins are promoted with `PUT /api/users/:id` by another admin. The cookie is `SameSite=Strict`, and in production also `Secure`, so browsers only send it over HTTPS.
- **Users.** Users can view, update and delete their own account. Admins can do this for any account, list all users, and change roles.
- **Listings.** Any signed-in user can create and browse listings. A listing has a title, an optional description, an asking price (`numeric(12,2)`) and a status: `active`, `sold` or `withdrawn`. Only the seller or an admin can update or delete a listing.
- **Deals.** A deal is a buyer's offer on an active listing. A buyer can't make an offer on their own listing, and can have only one pending offer per listing; the database enforces this with a partial unique index. The seller accepts or rejects an offer, and the buyer can withdraw it. Accepting an offer, in one database transaction:
  - marks the deal as accepted,
  - marks the listing as sold,
  - rejects every other pending offer on that listing.

  If another request changes the deal or the listing at the same moment, the whole transaction is rolled back and the API returns `409`. When a listing is withdrawn or marked sold, its pending offers are rejected in the same transaction. There's no endpoint to delete a deal, so deals are kept as history, but deleting a listing or a user also deletes their deals.

- **Rate limiting by role.** Arcjet limits each client to 5 requests per minute as a guest, 10 as a signed-in user and 20 as an admin. On top of that, a base rule in `src/config/arcjet.js` allows every client at most 5 requests per 2 seconds. Over either limit, the API returns `429 Too Many Requests` with a `Retry-After` header set to when Arcjet's limit resets (60 seconds if it isn't known). Arcjet also blocks common attacks (shield) and automated clients with `403`, though search-engine crawlers and link-preview bots are allowed.
- **CORS.** A web page on another site can only call the API if its origin is listed in `CORS_ORIGINS` (comma-separated). There's no frontend yet, so it's empty by default and no other site is allowed. In production it would be a parameter, `/acquisitions/prod/CORS_ORIGINS`, since `deploy-app` loads every parameter under that path into the app. Tools like curl and Postman aren't affected, because browsers enforce CORS.
- **Global error handler.** Errors return JSON and never include stack traces or internal error messages:

  | Cause                      | Status      | Body                                   |
  | -------------------------- | ----------- | -------------------------------------- |
  | Malformed JSON body        | `400`       | `{ "error": "Invalid JSON" }`          |
  | Body over the 100 kB limit | `413`       | `{ "error": "Payload too large" }`     |
  | Any other 4xx client error | that status | `{ "error": "Bad request" }`           |
  | Anything else              | `500`       | `{ "error": "Internal server error" }` |

## API endpoints

All bodies are JSON. "Signed in" means a valid `token` cookie from sign-up or sign-in.

### General

| Method | Path      | Who    | Description                                                                           |
| ------ | --------- | ------ | ------------------------------------------------------------------------------------- |
| GET    | `/`       | Anyone | Plain-text greeting                                                                   |
| GET    | `/health` | Anyone | Status, timestamp and uptime, used by the Docker health check and the deploy pipeline |
| GET    | `/api`    | Anyone | Confirms the API is running                                                           |

### Auth: `/api/auth`

| Method | Path        | Who    | Description                                                        |
| ------ | ----------- | ------ | ------------------------------------------------------------------ |
| POST   | `/sign-up`  | Anyone | Create an account (`name`, `email`, `password`) and sign in        |
| POST   | `/sign-in`  | Anyone | Sign in with `email` and `password`, which sets the `token` cookie |
| POST   | `/sign-out` | Anyone | Clear the `token` cookie                                           |

### Users: `/api/users`

| Method | Path   | Who                   | Description                                                         |
| ------ | ------ | --------------------- | ------------------------------------------------------------------- |
| GET    | `/`    | Admin                 | List all users                                                      |
| GET    | `/:id` | That user or an admin | Get one user                                                        |
| PUT    | `/:id` | That user or an admin | Update `name`, `email` or `password`; only admins can change `role` |
| DELETE | `/:id` | That user or an admin | Delete the account                                                  |

### Listings: `/api/listings`

| Method | Path   | Who             | Description                                                                                          |
| ------ | ------ | --------------- | ---------------------------------------------------------------------------------------------------- |
| GET    | `/`    | Signed in       | List listings, active by default; filter with `?status=active\|sold\|withdrawn`                      |
| GET    | `/:id` | Signed in       | Get one listing                                                                                      |
| POST   | `/`    | Signed in       | Create a listing (`title`, optional `description`, `asking_price`); the seller is the signed-in user |
| PUT    | `/:id` | Seller or admin | Update `title`, `description`, `asking_price` or `status`                                            |
| DELETE | `/:id` | Seller or admin | Delete the listing and its deals                                                                     |

### Deals: `/api/deals`

| Method | Path            | Who                       | Description                                                                                                                     |
| ------ | --------------- | ------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| POST   | `/`             | Signed in, not the seller | Make an offer (`listing_id`, `offer_amount`, optional `message`); the buyer is the signed-in user                               |
| GET    | `/`             | Signed in                 | List deals where you are the buyer or the seller (admins see all); filter with `?status=pending\|accepted\|rejected\|withdrawn` |
| GET    | `/:id`          | Buyer, seller or admin    | Get one deal                                                                                                                    |
| PATCH  | `/:id/accept`   | Seller                    | Accept a pending offer: the listing is sold and other pending offers are rejected                                               |
| PATCH  | `/:id/reject`   | Seller                    | Reject a pending offer                                                                                                          |
| PATCH  | `/:id/withdraw` | Buyer                     | Withdraw a pending offer                                                                                                        |

Common responses: `400` invalid input, `401` not signed in, token invalid, or wrong email or password, `403` not allowed, `404` not found, `409` the email is already in use, or the deal or listing is not in the right state (for example accepting a deal that is no longer pending), `429` rate limit exceeded (see the `Retry-After` header).

## Project structure

```
src/
  index.js        loads environment variables, then starts the server
  server.js       starts the HTTP server on PORT, and closes it cleanly on SIGTERM
  app.js          middleware order, route mounting, 404 and error handlers
  routes/         maps URLs and HTTP methods to middleware and controllers
  middleware/     authentication (authenticateToken, attachUser, requireRole) and Arcjet security
  controllers/    read requests, run validation, check permissions and state, shape responses
  validations/    Zod schemas for request bodies, URL params and query strings
  services/       business logic and database access with Drizzle
  models/         Drizzle table definitions (users, listings, deals)
  config/         database client, Arcjet, Winston logger (drizzle-kit's config is drizzle.config.js in the root)
  utils/          JWT, cookie, validation-error and expected-error helpers
drizzle/          generated SQL migrations
tests/            Jest and Supertest suites
scripts/          dev-setup.sh, and run-on-server.sh (runs a command on the server through SSM)
infra/
  bootstrap/      state bucket, GitHub OIDC provider, deploy and plan roles (local state)
  app/            network, instance and its first-boot script, IAM, logging and alarms (state in S3)
.github/          CI/CD workflows (workflows/) and the Dependabot config
```

## Environments and database

| Environment | Database                                                       | Used by                                                                                                                 |
| ----------- | -------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Production  | The main Neon database                                         | The deploy job in `build-and-deploy.yml` (migrations) and the app on EC2, through `DATABASE_URL` in SSM Parameter Store |
| Staging     | A long-lived Neon branch                                       | Your host machine, through `DATABASE_URL` in `.env`; also the parent of the dev branches                                |
| Development | A short-lived Neon branch that Neon Local creates from staging | The `app` container in `docker-compose.dev.yml`                                                                         |

How migrations flow:

1. Change a model in `src/models/`, then run `npm run db:generate` to create a SQL migration in `drizzle/`.
2. **Dev:** `npm run dev:docker` runs `npm run db:migrate` against **staging** (the `DATABASE_URL` in `.env`) before starting the containers. Neon Local then creates a fresh branch from staging, so the dev database starts with the latest schema. That branch is deleted when the containers stop.
3. **Production:** the deploy job in `build-and-deploy.yml` reads `DATABASE_URL` from SSM Parameter Store and runs `npm run db:migrate` against the **production** database before switching the container. If the migration fails, the job stops and the old version keeps running. Migrations must stay backward compatible, because the old code runs against the new schema for a few seconds, and a rollback doesn't undo them.

More detail on the Docker setup is in [README.docker.md](README.docker.md).

## Running locally

### Prerequisites

- Node.js 22 and npm
- Docker Desktop (or Docker Engine with Compose 2.22 or newer, for Compose Watch)
- A Neon project with a staging branch, plus a Neon API key
- An Arcjet key
- On Windows, Git for Windows, with npm set to run scripts in Git Bash. `npm test` sets environment variables inline and `npm run dev:docker` runs a bash script, so both need a POSIX shell:

  ```powershell
  npm config set script-shell "C:\Program Files\Git\bin\bash.exe"
  ```

### Setup

1. Install dependencies:

   ```bash
   npm install
   ```

2. Create the env files from the template. They are git-ignored; never commit real values.

   ```bash
   cp .env.example .env
   cp .env.example .env.development
   ```

   | File               | Set these                                                                                                                                                                                                |
   | ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
   | `.env`             | `DATABASE_URL` (the staging branch's connection string). It's only used on your host, by migrations and by the tests, which never connect to it.                                                         |
   | `.env.development` | `ARCJET_KEY`, plus the Neon Local settings `NEON_API_KEY`, `NEON_PROJECT_ID` and `PARENT_BRANCH_ID` (the staging branch's id). `DATABASE_URL` isn't needed; Docker Compose points the app at Neon Local. |

   `JWT_SECRET` is required when `NODE_ENV=production`, and the app refuses to start without it. When it isn't set in development and tests, a built-in dev-only secret is used and a warning is logged.

3. Start the development environment:

   ```bash
   npm run dev:docker
   ```

   This migrates staging, then starts Neon Local and the app with hot reload. The app is at http://localhost:3000. Stop it with `Ctrl+C` or `docker compose -f docker-compose.dev.yml down`.

   The app itself always runs in Docker, against its own temporary database branch. Node on your machine is only used for migrations, tests, linting and formatting.

4. Run the checks:

   ```bash
   npm run lint
   npm run format:check
   npm test
   ```

### Useful scripts

| Script                               | What it does                                       |
| ------------------------------------ | -------------------------------------------------- |
| `npm run dev`                        | What the dev container runs (`node --watch`)       |
| `npm run db:generate`                | Generate a migration from the models               |
| `npm run db:migrate`                 | Apply migrations to the database in `DATABASE_URL` |
| `npm run db:studio`                  | Open Drizzle Studio                                |
| `npm run lint:fix`, `npm run format` | Fix lint and formatting problems                   |

## CI/CD

| Workflow                                  | Runs on                                                                                    | What it does                                                                                                                    |
| ----------------------------------------- | ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------- |
| Lint and Format (`lint-and-format.yml`)   | Pull requests to `main` and `staging`, pushes to `staging`, and called by Build and Deploy | Runs ESLint and the Prettier check, and adds annotations for problems                                                           |
| Tests (`tests.yml`)                       | Pull requests to `main` and `staging`, pushes to `staging`, and called by Build and Deploy | Runs Jest with coverage, uploads the coverage report and adds a summary to the run                                              |
| Security (`security.yml`)                 | Pull requests to `main`, every Monday at 03:30 UTC, and called by Build and Deploy         | Runs `npm audit` on production dependencies and fails on high or critical findings                                              |
| Terraform (`terraform.yml`)               | Pull requests to `main` that change `infra/` or this workflow                              | `terraform fmt -check` and `validate` for both stacks, then `plan` for `infra/app` with a read-only role                        |
| Build and Deploy (`build-and-deploy.yml`) | Pushes to `main`, or a manual run                                                          | Runs tests, lint and the audit, builds and scans the image, pushes it if the scan passes, then deploys it to EC2 after approval |

Dependabot (`.github/dependabot.yml`) checks the GitHub Actions monthly and opens one pull request with any updates. Two actions are left out on purpose and updated by hand: the Trivy action, because the scanner decides whether a build passes, and `setup-terraform`, which is pinned by commit SHA until HashiCorp confirms its credentials were rotated after its December 2026 CI breach (HCSEC-2026-64).

The usual flow:

1. Work on a feature branch, for example `feature/deals`.
2. Open a pull request into `main`. Tests, Lint and Format, and Security run on it, plus Terraform if `infra/` changed.
3. When the checks pass, merge it.
4. The merge to `main` triggers Build and Deploy:
   1. Tests, lint and the dependency audit run again on the merged code.
   2. If all pass, the image is built for `linux/amd64` and loaded on the runner, and Trivy scans it. Any high or critical finding that has a fix fails the job, so nothing is pushed or deployed. The findings are added to the run summary either way.
   3. If the scan passes, the image is pushed as `<DOCKER_USERNAME>/acquisitions`, tagged `latest`, `main`, `sha-<short commit SHA>` and `prod-<timestamp>`.
   4. The deploy job waits for approval in the `production` environment.
   5. Once approved, it assumes the deploy role through OIDC, finds the running instance tagged `acquisitions-app` and records the digest of the image it's running.
   6. It runs `npm run db:migrate` against the production database, then runs `deploy-app` on the instance through SSM Run Command with the `sha-` image, and checks `https://acquisitions.duckdns.org/health`.
   7. If the deploy or the health check fails, it runs `deploy-app` with the recorded digest and checks health again. The run still ends as failed, so the bad release is visible.

The workflows need:

- Repository secrets `DOCKER_USERNAME` and `DOCKER_PASSWORD` (a Docker Hub access token), and `ALERT_EMAIL` for the Terraform plan.
- `ALERT_EMAIL` as a Dependabot secret too. Dependabot's pull requests can't read repository secrets, and its action updates to `terraform.yml` run the plan.
- A repository variable `AWS_PLAN_ROLE_ARN`, set to the `github_plan_role_arn` output of `infra/bootstrap`.
- A `production` environment with a required reviewer, deployments limited to `main`, and the variable `AWS_DEPLOY_ROLE_ARN` set to the `github_deploy_role_arn` output of `infra/bootstrap`.

## Infrastructure

Everything runs in `ap-south-1`, in two Terraform stacks:

| Stack             | Creates                                                                                                                                                                                              | State                      |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------- |
| `infra/bootstrap` | The S3 state bucket (versioned, encrypted, public access blocked), the GitHub OIDC provider, the deploy role and the read-only plan role                                                             | Local file, created once   |
| `infra/app`       | VPC, public subnet, internet gateway, route table, security group (80 and 443 in), instance role, `t3.micro` Amazon Linux 2023 instance, CloudWatch log groups (app and Caddy), alarms and SNS topic | S3, with S3-native locking |

```mermaid
flowchart LR
  user[Browser] -->|HTTPS| igw
  gha[GitHub Actions] --> oidc
  subgraph region["AWS ap-south-1"]
    subgraph vpc["VPC 10.0.0.0/16"]
      igw[Internet gateway]
      subgraph subnet["Public subnet 10.0.1.0/24, ap-south-1a"]
        subgraph sg["Security group: 80 and 443 in, all out"]
          ec2[EC2 t3.micro]
        end
      end
    end
    role[Instance role]
    params[SSM Parameter Store]
    logs[CloudWatch Logs]
    alarms[CloudWatch alarms]
    sns[SNS topic]
    oidc[GitHub OIDC provider]
    deploy[Deploy role]
    plan[Read-only plan role]
    state[(S3 state bucket)]
  end
  igw --> ec2
  ec2 -.-> role
  role -->|read secrets| params
  role -->|write logs| logs
  logs -->|error metric filters| alarms
  ec2 -->|status checks| alarms
  alarms --> sns
  sns -->|email| inbox[Alert email]
  oidc -->|production environment| deploy
  oidc -->|pull requests| plan
  deploy -->|read DATABASE_URL| params
  deploy -->|SSM Run Command| ec2
  plan -->|read state| state
```

On first boot, the instance's `user_data` installs Docker, installs a per-boot script that points the DuckDNS name at the instance (cloud-init runs it on every boot), creates a private Docker network, installs the `deploy-app` script, starts the app and starts Caddy in front of it. `deploy-app` leaves the app untouched if it's already running the requested image with the same secrets, so a rollback or a re-run doesn't restart it for nothing. When it does replace the container, it then removes images no container uses, so old images don't fill the instance's 8 GB disk. A rollback pulls its image again by digest, so nothing it needs is lost. A failed cleanup doesn't fail the deploy.

### Setting it up from scratch

1. Apply `infra/bootstrap` once from your machine (`terraform init`, then `terraform apply`).
2. Create the parameters the server reads, as `SecureString`:
   - `/acquisitions/prod/DATABASE_URL`, `/acquisitions/prod/JWT_SECRET`, `/acquisitions/prod/ARCJET_KEY` (loaded into the app)
   - `/acquisitions/infra/DUCKDNS_TOKEN` (used on every boot to update DuckDNS, never given to the app)
3. Add the GitHub secrets, variables and `production` environment listed under [CI/CD](#cicd).
4. Run Build and Deploy once from the Actions tab (Run workflow), so an image exists on Docker Hub before the server's first boot pulls it. Reject the deployment when it asks for approval, since there's no server yet. First boot stops if the pull fails, and Caddy never starts.
5. Copy `infra/app/terraform.tfvars.example` to `terraform.tfvars` (git-ignored) and set `alert_email`.
6. Apply `infra/app` (`terraform init`, then `terraform apply`), and confirm the SNS subscription email so alarms can reach you.

The names tied to this account are set in the code: the state bucket in `infra/bootstrap/main.tf` and the backend block of `infra/app/main.tf`, the GitHub repository in the OIDC trust policies in `infra/bootstrap/main.tf`, the Docker Hub repository in `app_image` (`infra/app/variables.tf`) and the deploy job's `env` in `build-and-deploy.yml`, and the domain in `duckdns_subdomain` (`infra/app/variables.tf`) and the deploy job's `APP_URL`.

### Design choices

- **One instance in a public subnet, no load balancer or NAT gateway.** It keeps the project within the free tier. The security group only allows 80 and 443, and the app itself isn't published. For production traffic the usual layout would be a load balancer in public subnets, instances in private subnets across two Availability Zones, and a NAT gateway.
- **Apply stays manual.** CI plans infrastructure changes with a read-only role. Applying from CI would need a role with write access to the account.
- **Migrations aren't rolled back.** A rollback restores the previous image only, so migrations must stay backward compatible (add first, remove in a later release).

## Testing

`npm test` runs six Jest suites:

| Suite                              | Covers                                                                                                                                                                     |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `app.test.js`                      | `/health`, `/api`, the 404 handler and CORS                                                                                                                                |
| `auth.middleware.test.js`          | `attachUser`: valid, missing, invalid and forged tokens                                                                                                                    |
| `authorization-and-errors.test.js` | `requireRole`, admin-only `GET /api/users`, and the global error handler (400, 413, 500)                                                                                   |
| `listings.test.js`                 | Listings endpoints: auth, validation, seller and admin permissions, 404s                                                                                                   |
| `deals.test.js`                    | Deals endpoints: validation, own-listing and non-active-listing rules, duplicate offers, who can view, accept, reject and withdraw, and 409s for deals that aren't pending |
| `rate-limit.test.js`               | That guests, users and admins get the right rate-limit tier, and that rate-limited requests get `429` with `Retry-After` while bot and shield blocks get `403`             |

The tests need no database or network. `listings`, `deals`, `authorization-and-errors` and `rate-limit` mock the database config and the service they call; the API suites replace the Arcjet middleware with a pass-through, and the rate-limit suite mocks the Arcjet client itself. `app.test.js` loads the real database client, which never connects but needs `DATABASE_URL` set to some value: CI uses a placeholder, and locally it comes from `.env`. Because the services are mocked, the SQL in `src/services/` is not exercised by these tests, including the transactions behind accepting an offer and rejecting offers when a listing is withdrawn or sold. Check those changes against a Neon branch.

## Roadmap

- Run the app on Kubernetes
- Pagination and indexes for the list endpoints, soft delete for listings and users
- Integration tests against a real Neon branch
