# Local setup

Your first day should end with the ledger service running on your laptop.

## Prerequisites

- macOS or Linux with Docker running.
- Bun, at the version pinned in `package.json`.
- Access to the `dev` AWS account through single sign-on.

## Steps

1. Clone the repository and install dependencies:

   ```sh
   git clone git@example.com:acme/ledger.git
   cd ledger
   bun install --frozen-lockfile
   ```

2. Start Postgres and wait until it reports healthy:

   ```sh
   docker compose up -d --wait db
   ```

3. Copy `.env.example` to `.env`. It contains no secrets; credentials come from
   your AWS profile.

4. Run the checks. All of them must pass before you open a pull request:

   ```sh
   bun run lint && bun run typecheck && bun test
   ```

## Troubleshooting

### `bun install` fails with a lockfile error

Your Bun is older than the pinned version. Upgrade it and run the install
again.

### The database never becomes healthy

Another Postgres is probably using the port. Stop it, or change the published
port in `compose.yaml` and in `DATABASE_URL` together.
