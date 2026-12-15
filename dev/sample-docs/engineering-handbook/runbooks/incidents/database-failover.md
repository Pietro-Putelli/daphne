---
title: "Runbook: Postgres primary failover"
tags: [runbook, postgres, incident]
author: Platform team
---

# Runbook: Postgres primary failover

- **Owner:** Platform team
- **Alert:** `LedgerPostgresPrimaryUnavailable`
- **Severity:** SEV-1 while writes are failing

Use this runbook when the Postgres primary for the ledger service stops
accepting writes. Reads keep working from the replicas, so customers can still
see balances, but no payment can be recorded.

## 1. Confirm the primary is really down

Do not fail over on a single alert. Network blips trigger the alert more often
than real outages do.

1. Open the database dashboard and check the write latency graph. A real
   outage shows writes dropping to zero, not just slowing down.
2. From a bastion host, try a direct connection:

   ```sh
   psql "$LEDGER_PRIMARY_URL" -c 'SELECT 1'
   ```

3. If the connection succeeds within ten seconds, the primary is alive. Stop
   here and investigate the network path instead.

## 2. Stop the writers

Before promoting a replica, make sure nothing can still write to the old
primary. Two primaries accepting writes at the same time is far worse than a
few minutes of downtime, because the two histories cannot be merged
automatically.

1. Scale the ledger API to zero write workers:

   ```sh
   ledgerctl scale writers=0
   ```

2. Pause the payment import job. It writes directly to the database and does
   not go through the API.
3. Post in the incident channel that writes are stopped, with the time.

## 3. Promote the replica

Pick the replica with the smallest replication lag. The dashboard lists lag
per replica; anything under one second is acceptable.

```sh
ledgerctl db promote --replica <name>
```

Promotion takes about thirty seconds. The command waits until the new primary
accepts writes and prints its address.

## 4. Point the writers at the new primary

1. Update the `ledger/primary-url` secret with the address printed above.
2. Scale the writers back up:

   ```sh
   ledgerctl scale writers=4
   ```

3. Resume the payment import job.
4. Watch the write latency graph for ten minutes. It should return to its
   usual level within two.

## 5. After the incident

- Do not restart the old primary. If it comes back on its own, it must be
  rebuilt as a replica from the new primary before it is used again.
- Check for payments that were accepted by the API but failed to commit during
  the outage. They are listed in the `failed_commits` report and must be
  retried by hand, because the API already returned an error to the customer.
- Rebuild the derived stores (search index and cache) as described in
  [ADR 0001](../../../architecture-decisions/0001-postgres-is-the-source-of-truth.md).
- Write the post-incident review within five working days.

## Known failure modes

| Symptom                                  | Cause                               | Fix                                 |
| ---------------------------------------- | ----------------------------------- | ----------------------------------- |
| Promotion hangs for more than 2 minutes  | Replica still replaying WAL         | Wait, or pick another replica       |
| Writers fail with "read-only transaction" | Old address cached in the connection pool | Restart the API pods          |
| Replication lag grows after failover     | Remaining replicas follow old primary | Re-point them with `ledgerctl db follow` |
