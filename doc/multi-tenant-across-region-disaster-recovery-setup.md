# Multi-tenant app across-region disaster recovery (SAP HANA Cloud multi-region DR)

| | |
|---|---|
| **Applies to** | `btp-bookshop-mte`: a CAP Node.js app with an `@sap/cds-mtxs` sidecar, the SaaS Provisioning service (`saas-registry`) and an approuter, with one route per subscriber created through the CF API (`BTP_CFAPI`). |
| **Database** | SAP HANA Cloud with **multi-region disaster recovery**: an asynchronous replica in the BTP-defined paired region (for example eu10 ⇄ eu13). |
| **Status** | Analysis and runbook draft, 2026-12-16. Steps marked **🔶 validate** go beyond what SAP documents. Prove them in a non-productive DR drill before you rely on them. |

---

## 1. Short answer

> **Q: If we fail over HANA Cloud to the other region, are the multi-tenant subscriptions and HDI containers available there as well?**

**The tenant data, yes. The subscriptions, no.**

| Asset | Replicated to the failover region? | Usable there after failover without extra work? |
|---|---|---|
| Tenant HDI containers: schemas, tables, data, including the `db/data` CSV content and anything subscribers changed | ✅ Yes. The whole database is replicated asynchronously, so expect some data loss (RPO > 0). | ❌ No. The BTP objects that point to the containers (Service Manager instances and bindings, labels) stay in the primary region. |
| `t0` technical tenant (cds-mtxs tenant registry `cds.xt.Tenants`: tenant ID, subdomain, metadata) | ✅ Yes. It's an HDI container like the others. | ❌ No, for the same reason. |
| DB users and passwords of the container bindings, plus the identity-provider and X.509 configuration in HANA | ✅ Yes. The user store is replicated. | ⚠️ They work only after failover. You can't retrieve them in the failover region, because the bindings live in the primary region's Service Manager. |
| HANA instance mapping (CF org/space ↔ HANA instance) | ❌ No. It's a region-specific configuration. | You must configure it on the replica. |
| HANA allowed connections / IP allowlist, private link | ❌ No. These are region-specific configurations. | You must configure them on the replica. |
| SaaS registry application and **subscriptions** | ❌ No. | Subscriber subaccounts must be in the **same region** as the provider, so every subscriber re-subscribes from a subaccount in the failover region and gets a **new tenant ID**. |
| XSUAA app, subscriber role collections and assignments | ❌ No. | Recreate them in the failover region. |
| Per-subscriber CF routes, destination `BTP_CFAPI`, CF apps | ❌ No. | Deploy the apps and the destination in the failover region. Routes get recreated on re-subscription by our subscription hook. |

> **Q: How can we restore the multi-tenant registration and the subscribers' data in the new region?**

1. **Deploy a standby copy of the whole app in the DR subaccount.** Do this up front, kept stopped.
2. **Fail over HANA.**
3. **Make the replicated containers manageable again in the DR region.**
4. **Let each subscriber re-subscribe from a DR subaccount.** On subscription, the sidecar **re-links (adopts)** the subscriber's replicated container to the new tenant ID instead of creating an empty one.

How step 3 works depends on how containers are managed:

| Container manager | DR support | Recommendation |
|---|---|---|
| **HANA Cloud native multitenancy / Tenant Management Service (TMS v2, `hana-cloud` / `hana-multitenancy`)** | SAP-documented multi-region DR: the multitenancy instances are paired, and tenant and container metadata are rebuilt on failover. | **Recommended (Strategy A, §4).** cds-mtxs supports TMS v2 out of the box. |
| **Service Manager** (`service-manager` / `container`, what this sample uses today) | No built-in multi-region support. SAP documents pairing only for CF-managed `hana`/`hdi-shared` instances (single-tenant CAP example). | **Recovery only (Strategy B, §5):** after failover, take over the orphaned containers by name through TMS. Better: migrate to TMS before a disaster happens. |

---

## 2. Analysis

### 2.1 What SAP HANA Cloud multi-region DR does (and doesn't do)

These facts come from the SAP HANA Cloud Administration Guide; see [R1]–[R4].

- **Replication.** The replica is **asynchronous**, in the paired region, and **active-passive**. Only **manual** failover is supported, and "the most recent changes … may be lost during a failover" [R1].
- **Endpoints.** The source and the replica have **different SQL endpoints and different instance IDs** [R1]. Applications must therefore get the replica's endpoint, through new bindings in the DR region.
- **Failover is one-way.** You promote the replica with `dr_setup: {op: promote, values: [forced]}` [R2]. Afterwards the pair is **detached**: "Detached instances cannot be re-paired." To protect the database again, deactivate the pairing and create a **new** secondary [R1][R2].
- **Some features must be re-enabled after failover.** High availability, near-zero-downtime operations and elastic compute nodes **are not enabled** on the promoted replica [R1].
- **Region-specific configuration isn't replicated.** Instance mapping, allowed connections and private link are **not** shared between the two instances [R1].
- **The user catalog is replicated.** That includes users, roles, PSEs, and the X.509, SAML and JWT providers. However, SAP says not to use HDI-broker binding credentials against the replica **while replication is active**: logon attempts can lock the user, and the lock also affects the primary. "These credentials can only be used after a failover" [R3].
- **Only two BTP services have built-in multi-region support:** the SAP HANA Cloud database and Data Lake Files [R5]. That rules out Service Manager, SaaS Provisioning, XSUAA, Destination, Cloud Foundry routes and HTML5 repo.
- **The BTP DR setup is your job.** You set up the DR subaccount (shared responsibility): trust/IdP, entitlements, role collections, destinations, environment variables and bindings [R6].
- **Subaccount pairing is required.** Multi-region DR needs a **subaccount pair** in a BTP-defined **region pair** [R7][R8]. Subaccount-level and regional-level failover are "**currently in development**" [R9].

### 2.2 How cds-mtxs finds a tenant's database, and why that breaks on failover

The relevant code is in `@sap/cds-mtxs` 4.2, `srv/plugins/hana/*` (version installed in this repo).

**With Service Manager** (`srv-mgr-v2.js`):
- Each tenant gets a Service Manager instance of `hana`/`hdi-shared`, labeled `tenant_id=<btp-tenant-id>`, plus a binding labeled the same way.
- The sidecar and the CAP service look up the binding by these labels, through the **primary region's** Service Manager.
- If no binding is found, `acquire()` **creates a new, empty container**.

**With TMS v2** (`tms.js`):
- A *HANA tenant* is created per BTP tenant. Its ID is a SHA-256 of `hana_tenant_prefix + btp-tenant`, unless `hana_tenant_id` is passed.
- Inside it, the HDI container is labeled `tenant_id=<btp-tenant-id>`.
- Lookups query TMS by the container label `tenant_id=<btp-tenant-id>`.
- SAP documents that after a multi-region failover, the TMS instance in the DR region rebuilds "tenant IDs, tenant access information, … container references, and labels", and that **"Tenant labels remain unchanged"** [R10][R11].

**Why this breaks:**
1. In the DR region, the Service Manager is a different, empty registry. With Service Manager there's **nothing** that points at the replicated containers.
2. Subscribers must re-subscribe from a DR subaccount, because consumer subaccounts must be in the same region as the provider [R12]. That subaccount has a **different tenant ID** (`N`) from the original (`O`). So even with TMS, where the container *is* found, it's labeled `tenant_id=O`, while cds-mtxs will look for `tenant_id=N`.
   → On re-subscription, a small **adoption** step must re-label the old container for the new tenant ID (§4.4). Without it, cds-mtxs silently creates a new container that holds only the initial CSV data.
3. `t0` is the exception: its ID is literally `t0` in both regions. With TMS and the **same** `hana_tenant_prefix`, the DR sidecar finds the replicated `t0`, and with it the old tenant registry. The registry holds the old tenant IDs and subdomains, so it's the mapping table needed for adoption.

### 2.3 What this app adds on top

- **Routes.** The sidecar creates and deletes `<subdomain>-<approuter-host>.<domain>` through `BTP_CFAPI` on subscribe and unsubscribe. In the DR region, re-subscription creates the routes on the DR region's domain, provided `BTP_CFAPI` exists there and points to the DR region's CF API.
- **URLs change.** Subscriber URLs move from, for example, `*.cfapps.eu10.hana.ondemand.com` to `*.cfapps.eu13.hana.ondemand.com`. For stable URLs, use a **custom domain** and switch DNS (§3.6).
- **The upgrade hook fails while the DR database is read-only.** At deploy time, `mta.yaml` runs the `upgrade-all` task hook (`cds-mtx upgrade '*'`). On a standby deployment it fails until failover, so the standby must skip it (§3.5).

---

## 3. One-time DR setup (before any disaster)

Example: primary **eu10** (Frankfurt, AWS) and DR **eu13** (Milan, AWS). Use your own pair from [R8].

### 3.1 BTP accounts

1. **Create the DR provider subaccount and pair it.** Create it in the paired region (same global account), and pair it with the productive provider subaccount [R7][R13]:
   ```sh
   btp create disaster-recovery/subaccount-pair \
     --subaccount <productive-provider-subaccount-id> --with-subaccount <dr-provider-subaccount-id>
   btp get disaster-recovery/subaccount-pair --subaccount <productive-provider-subaccount-id>
   ```
   This needs the Global Account Administrator role, plus Subaccount Administrator or Central Disaster Recovery Administrator on both subaccounts [R13].
2. **Mirror the provider configuration** in the DR subaccount, as described in [R6]:
   - **Entitlements:** HANA Cloud (`hana-cloud` with the `hana` plan, plus `hana-multitenancy` for Strategy A), `service-manager` (`container`, for Strategy B), `xsuaa`, `saas-registry`, `destination`, CF runtime memory.
   - **CF environment:** org and space. Using the same names keeps `xsappname`/`appName` predictable.
   - **Trust:** the **same IdP**. SAP Cloud Identity Services is recommended so users and the JWT issuer stay the same [R3][R6].
   - **Destination `BTP_CFAPI`:** URL `https://api.cf.eu13.hana.ondemand.com`, token URL `https://login.cf.eu13.hana.ondemand.com/oauth/token`, and a technical user with **Space Developer** in the DR space. See README.md.
3. **Subscribers' DR subaccounts:** each subscriber needs a subaccount in the DR region (eu13) that they will subscribe from after failover.
   - Agree on **the same subdomain** as in the primary region. Subdomains are unique per region, so the same name is free in eu13. That makes the mapping from old tenant to new tenant trivial (§4.4).
   - It also keeps the URL pattern the same.
   - Optionally pair the subscriber subaccounts too [R13]. That only matters if they host their own DR-protected services.
   - Mirror the subscribers' trust, role collections and user assignments (for example, a role collection holding the `Admin` role template), or script it.

### 3.2 HANA Cloud

1. **Prepare the primary instance.** The pairing fails if any of these is present:
   - storage auto-upsize
   - existing snapshots
   - plug-ins
   - an associated data lake
2. **Create the replica in the DR subaccount** with `dr_setup.op = pair` and the **same size** as the primary [R2][R10]:
   ```sh
   cf create-service hana-cloud hana <hana-dr> -c '{
     "data": { "memory": 32, "vcpu": 2, "storage": 120, "edition": "cloud", "systempassword": "<pwd>" },
     "dr_setup": { "op": "pair", "values": ["<primary-hana-instance-id>"] } }'
   cf service <hana-dr> --params      # expect dr_setup.dr_status MultiRegionFailoverReady=True
   ```
3. **Configure the replica's region-specific settings** [R1][R3]:
   - **Instance mapping:** map the replica to the DR subaccount or CF org/space. You can do this before failover.
   - **Allowed connections / IP allowlist:** include the DR region's CF egress IPs.
   - **Private link**, if used.
   - **Identity providers:** if the DR region uses a different X.509 CA or JWT/SAML issuer, create the extra provider on the **primary** while it's writable, so it gets replicated.
4. **Optional, as a second safety net:** regularly create cloning-template backups into a Data Lake Files instance in the DR region [R1]. This is mandatory on SAP Cloud Infrastructure regions, where backups aren't replicated.

### 3.3 Strategy A only: switch tenant containers to HANA TMS v2 (recommended)

Do this in the **primary** region first. It also brings the existing Service Manager tenants over.

1. **Create the multitenancy instance and point the sidecar at it.** Create `hana-cloud` / `hana-multitenancy` in the primary subaccount, and change the `-db` resource [R14]:
   ```yaml
   - name: btp-bookshop-mte-db
     type: org.cloudfoundry.managed-service
     parameters:
       service: hana-cloud
       service-plan: hana-multitenancy   # ONLY this plan (container isolation per app)
   ```
   Then set this on the **mtx** module (`CDS_CONFIG` or `package.json`) [R14]:
   ```json
   { "requires": { "cds.xt.DeploymentService": { "hdi": { "create": {
       "database_id": "<primary-hana-instance-id>",
       "hana_tenant_prefix": "btp-bookshop-mte"
   } } } } }
   ```
   - **The prefix is mandatory**, and it must be **identical in both regions**. It determines the HANA tenant ID of `t0` and of every tenant, as `sha256(prefix+tenant)`.
   - `database_id` differs per region. It's the ID of the HANA instance in that region.
   - With TMS v2, jobs `clusterSize` is forced to 1 [R14].
2. **Move the existing tenants from Service Manager into TMS.** SAP calls this *Migrate a Schema or an HDI Container to a Database Tenant* [R15]. See also *Migration of existing Service Manager-based applications* and *Switch application to HANA TMS v2* in [R14]. Migrate **`t0` as well**.
   1. Bind both services, and use a cds profile (`[hanatms]`) to switch the app over.
   2. For each tenant, run `POST /tenants/v2/tenants/<hanaTenantId>/containers {"type":"hdi","sourceInstanceID":"<sm-instance-id>"}`. Keep the label `tenant_id=<btp-tenant>`.
3. **Make sure every HANA tenant is DR-capable.** Tenants and containers created through `hana-multitenancy-admin` or HANA Cloud Central break failover. Remap them onto the `hana-multitenancy` instance [R16].
4. **Create the paired multitenancy instance in the DR subaccount** [R10]:
   ```sh
   cf create-service hana-cloud hana-multitenancy btp-bookshop-mte-db -c '{
     "dr_setup": { "op": "pair", "values": ["<primary-hana-multitenancy-instance-id>"] } }'
   ```
   It must have the **same name** as in `mta.yaml`, so the standby deployment binds to it instead of creating a new one.

### 3.4 Strategy B only: keep Service Manager, but record what recovery needs

If you can't migrate yet, make sure the replicated `t0` contains enough information to find each tenant's container after failover:

- **Record each tenant's container schema name** in the tenant's metadata. The sidecar can read it from the tenant's binding (`credentials.schema`) after `next()` in the `UPDATE tenant` handler, and write it into `cds.xt.Tenants.metadata`. Because `t0` is replicated, the mapping travels with the database.
  **🔶 validate:** this is a sidecar code change and isn't implemented yet.
- **Also record `t0`'s own schema name** outside the database, for example in the runbook.
- **Note** that `hdi-shared` instances created **through Service Manager** can't be paired today: SAP documents `dr_setup` pairing only for CF-managed HDI instances [R17], and Service Manager has no multi-region support [R5].

### 3.5 Deploy the standby application in the DR subaccount

Deploy the **same MTAR** with a DR extension descriptor. Keep it **stopped**, and make sure it **never deploys to the database** while the database is a read-only replica. The single-tenant pattern for this is in [R17].

1. **Make the upgrade hook skippable.** This is a recommended change to `mta.yaml`: the task inherits the app's environment, so the standby can turn the hook into a no-op.
   ```yaml
   hooks:
     - name: upgrade-all
       ...
       parameters:
         command: "if [ \"$DR_STANDBY\" = \"true\" ]; then echo 'DR standby: skip upgrade'; else cds-mtx upgrade '*'; fi"
   ```
2. **Write `mta-dr.mtaext`** with the DR-specific values:
   ```yaml
   _schema-version: '3.3'
   ID: btp-bookshop-mte-dr
   extends: btp-bookshop-mte
   modules:
     - name: btp-bookshop-mte-mtx
       properties:
         DR_STANDBY: "true"
         CDS_CONFIG: '{"requires":{"cds.xt.DeploymentService":{"hdi":{"create":{"database_id":"<dr-hana-instance-id>","hana_tenant_prefix":"btp-bookshop-mte"}}}}}'
   resources:
     - name: btp-bookshop-mte-registry
       parameters:
         config:
           displayName: Bookshop MTE (DR)
   ```
3. **Deploy without starting:**
   ```sh
   cf target -a https://api.cf.eu13.hana.ondemand.com -o <org> -s <space>
   cf deploy mta_archives/btp-bookshop-mte.mtar -e mta-dr.mtaext --no-start
   ```
   This creates the DR region's `xsuaa`, `saas-registry`, `destination` and db resources, plus the stopped apps.
   - Because the SaaS registry instance exists, the app appears in the DR region's marketplace. Subscriptions fail while the sidecar is stopped. That's intended: communicate that subscribers must not subscribe in DR before a failover.
   - Redeploy the standby with every productive release, so the code and the CDS model in both regions stay identical.

### 3.6 Stable URLs (optional, recommended)

Without a custom domain, every subscriber URL changes on failover.

1. Register a custom domain with a wildcard certificate (for example `*.bookshop.example.com`) in **both** regions, using SAP Custom Domain Service.
2. Set `APPROUTER_DOMAIN` (sidecar) and `TENANT_HOST_PATTERN`/`SUBSCRIPTION_URL` to that domain.
3. Fail over by switching DNS, or put a global traffic manager in front (see the SAP reference architectures in [R18]).

---

## 4. Failover runbook – Strategy A (HANA TMS v2, recommended)

Times in brackets are indicative only.

### 4.1 Decide and freeze (T+0)

1. **Confirm it's a regional outage** and that the DR region is healthy. Failover is **irreversible**: you can't fail back from the promoted instance [R10]. A drill on production therefore means rebuilding the DR setup afterwards.
2. **If the primary is still reachable**, stop the primary apps to avoid split-brain writes:
   ```sh
   cf stop btp-bookshop-mte; cf stop btp-bookshop-mte-srv; cf stop btp-bookshop-mte-mtx
   ```
3. **Tell subscribers** about the outage and the data-loss window (RPO = replication lag at the time of the disaster).

### 4.2 Promote the database layer (T+5 min)

All commands run in the DR subaccount:

```sh
cf target -a https://api.cf.eu13.hana.ondemand.com -o <org> -s <space>
# 1. HANA instance first (recommended order) [R11]
cf update-service <hana-dr> -c '{"dr_setup":{"op":"promote","values":["forced"]}}'
cf service <hana-dr>          # wait until the update succeeded / instance running
# 2. then the multitenancy (TMS) instance
cf update-service btp-bookshop-mte-db -c '{"dr_setup":{"op":"promote","values":["forced"]}}'
cf service btp-bookshop-mte-db
```

- With multitenancy, failover can take longer, because TMS rebuilds the tenant metadata [R10].
- After promotion, re-enable high availability or elastic compute nodes on the instance if you need them [R1].
- Check the replica's instance mapping, allowed connections and private link (§3.2).

### 4.3 Start the DR application (T+30 min)

1. **Clear the standby flag and start the sidecar:**
   ```sh
   cf unset-env btp-bookshop-mte-mtx DR_STANDBY
   cf start btp-bookshop-mte-mtx
   ```
   On startup, the sidecar finds `t0` through TMS: same `hana_tenant_prefix`, label `tenant_id=t0`. You now have the **replicated tenant registry**, with the old tenant IDs and subdomains.
2. **Upgrade the replicated containers once**, to align the HDI runtime with the deployed model:
   ```sh
   cf run-task btp-bookshop-mte-mtx --name upgrade-all --command "cds-mtx upgrade '*'" -m 512M
   ```
   **🔶 validate:** this runs against the old tenant IDs, which still carry their old labels. That's fine, because it only redeploys the model.
3. **Start the rest:**
   ```sh
   cf start btp-bookshop-mte-srv && cf start btp-bookshop-mte
   ```

### 4.4 Re-subscribe each subscriber and adopt the replicated container

1. **The subscriber subscribes.** The subscriber's admin opens the DR subaccount (eu13, same subdomain) and subscribes via *Instances and Subscriptions*. They get a new tenant ID `N`.
2. **The sidecar adopts the old container** inside the `UPDATE tenant` handler, *before* `next()`.
   **🔶 validate:** this handler doesn't exist yet in `mtx/sidecar/server.js`. Sketch:
   ```js
   // Strategy A adoption sketch: runs only in the DR deployment (e.g. guarded by an env var DR_ADOPT=true)
   const { subscribedSubdomain: sub, subscribedTenantId: N } = req.data
   const old = (await cds.tx({ tenant: 't0' }, tx => tx.run(SELECT.from('cds.xt.Tenants').columns('ID','metadata'))))
     .find(t => t.ID !== N && JSON.parse(t.metadata ?? '{}').subscribedSubdomain === sub)
   if (old) {
     // 1. find the replicated container labeled tenant_id=<old.ID> via TMS:
     //    GET /tenants/v2/tenants?containerFilter=hassubset(labels,["tenant_id=<old.ID>"])&$expand=containers
     // 2. relabel it: tenant_id=<old.ID> → tenant_id=<N>
     //    (TMS REST API "Create and Manage Labels")
     // 3. remove the stale registry row so `cds-mtx upgrade '*'` no longer targets <old.ID>:
     await cds.tx({ tenant: 't0' }, tx => tx.run(DELETE.from('cds.xt.Tenants').where({ ID: old.ID })))
   }
   await createRoute(sub)
   return next()   // cds-mtxs now finds the container for <N> and redeploys the model onto it: data is preserved
   ```
   - Use the TMS client bound to the sidecar (`cds.xt.containerManager` / `db.credentials.baseurl` + `uaa`).
   - The relabeling API is documented under *Create and Manage Labels Using the Tenant Management Service REST API*, linked from [R15]. Confirm that container labels are mutable through it.
   - The HANA tenant ID stays the old one, `sha256(prefix+O)`. That's fine: cds-mtxs finds containers by their **container label**, not by the HANA tenant ID. Optionally relabel the HANA tenant `name=` label too.
3. **Check the result:**
   - The route `<sub>-<host>.<dr-domain>` exists and is mapped.
   - The subscriber logs in, and the books, orders and stock show the **replicated** data, not just the initial CSV rows.
4. **Restore access:** the subscriber's admin re-creates role collections (for example with the `Admin` template) and user assignments in the DR subaccount, or uses the scripted mirror from §3.1.

### 4.5 Clean up and re-protect

1. **When the primary region is back:**
   - Delete the old primary multitenancy instance, but only after the database failover is fully complete [R10].
   - Unsubscribe the old tenants in the primary region, or delete the old subaccounts.
     **⚠️** Make sure the old primary sidecar is **not** connected to the promoted DR database, otherwise unsubscribing would drop the containers you just adopted.
2. **Deactivate the old pairing on the DR instances:**
   ```sh
   cf update-service <hana-dr> -c '{"dr_setup":{"op":"deactivate","values":[]}}'
   cf update-service btp-bookshop-mte-db -c '{"dr_setup":{"op":"deactivate","values":[]}}'
   ```
3. **Re-establish DR in the reverse direction:** the DR region becomes the primary. Create **new** paired instances in the original region and repeat §3 [R2][R17].
   - "Failback" means doing this a second time, ideally in a planned window with the apps stopped, so that a forced promotion loses nothing.
   - It also means another re-subscription and adoption round for subscribers, because their tenant IDs change again.

---

## 5. Failover runbook – Strategy B (Service Manager containers, no prior migration)

Use this only if a disaster hits before you migrated to TMS. **Everything below is 🔶 validate**: it combines documented building blocks in a way SAP doesn't document for disaster recovery.

1. **Promote HANA** as in §4.2, HANA instance only.
2. **Create the multitenancy instance in the DR subaccount:** `hana-cloud` / `hana-multitenancy`, no pairing, named as the `-db` resource. Deploy or switch the DR sidecar to TMS v2, as in §3.3, with the DR region's `database_id` and a prefix.
3. **List the orphaned containers** on the promoted instance, as DBADMIN:
   ```sql
   SELECT CONTAINER_NAME FROM _SYS_DI.M_ALL_CONTAINERS;
   ```
   Map each one to its tenant using the schema names recorded in `t0` metadata (§3.4).
4. **Re-attach the containers by name into TMS**, `t0` first. This is the documented mechanism for containers whose source service instance is gone [R15]:
   ```http
   POST https://api.gateway.orchestration.<landscape>.hanacloud.ondemand.com/tenants/v2/tenants/<hanaTenantId>/containers
   { "type": "hdi", "sourceContainerName": "<CONTAINER_NAME>" }
   ```
   - Then set the label `tenant_id=<old-tenant-id>` (or `t0`).
   - For `t0`, `<hanaTenantId>` must match what cds-mtxs computes for `t0` with the chosen prefix. Alternatively, create the HANA tenant first and look it up by its labels.
5. **Continue with §4.3 to §4.5.**
6. **If re-attaching isn't possible:** subscribers re-subscribe and get fresh containers. Then copy the data from the orphaned schemas into the new containers with SQL:
   1. As DBADMIN, create a migration user.
   2. Grant it `SELECT` on the old container schemas, using the HDI container API (`GRANT_CONTAINER_SCHEMA_PRIVILEGES`) with the replicated container admin user.
   3. Run `INSERT … SELECT` or a cds script per entity, inside `cds.tx({ tenant: N })`.

---

## 6. Things to decide or validate in a drill

| # | Item | Why |
|---|---|---|
| 1 | Migrate tenant containers to HANA TMS v2 **before** relying on DR | This is the only path with SAP-documented multi-region support for tenant metadata [R10]. |
| 2 | Container label relabeling via the TMS API (`tenant_id=O → N`) | This is the core of adoption (§4.4). Confirm the API and the permissions on a test tenant. |
| 3 | Same `hana_tenant_prefix` in both regions, and the `t0` lookup after failover | Without them, the DR sidecar can't find the replicated tenant registry. |
| 4 | Subscribers' DR subaccounts with the same subdomain, plus role-collection mirroring | This is the mapping key from old tenant to new tenant, and it controls user access after failover. |
| 5 | Standby deploy with `DR_STANDBY` (skip the upgrade hook) and `--no-start` | Prevents writes or deploys against the read-only replica [R17]. |
| 6 | RPO/RTO agreement with subscribers | Async replication loses the most recent changes. Re-subscribing adds RTO per subscriber. |
| 7 | Custom domain + DNS switch | Keeps subscriber URLs stable. |
| 8 | Drill environment | A forced failover is one-way, and detached instances can't be re-paired [R1]. Run drills on a separate non-productive pair. |
| 9 | BTP subaccount-level failover (in development) [R9] | May later remove the need to re-subscribe and re-label. Revisit this design when it's released. |

---

## 7. References

| Ref | Title | URL |
|---|---|---|
| R1 | SAP HANA Cloud – Multi-Region Disaster Recovery | https://help.sap.com/docs/hana-cloud/sap-hana-cloud-administration-guide/multi-region-disaster-recovery |
| R2 | Configure Multi-Region Disaster Recovery for SAP HANA Database (`dr_setup` pair / promote / deactivate) | https://help.sap.com/docs/hana-cloud/sap-hana-cloud-administration-guide/configure-multi-region-disaster-recovery-for-sap-hana-database |
| R3 | Connecting to the Secondary Region Replica Instance (replicated user store, HDI binding caution, IdP / X.509 notes) | https://help.sap.com/docs/hana-cloud/sap-hana-cloud-administration-guide/connecting-to-secondary-region-replica-instance |
| R4 | Remote Source Connections After Multi-Region Failover | https://help.sap.com/docs/hana-cloud/sap-hana-cloud-administration-guide/troubleshooting-after-multi-region-failover |
| R5 | SAP BTP – Services with Built-In Multi-Region Support | https://help.sap.com/docs/btp/sap-btp-multi-region-guide/btp-services-with-built-in-multi-region-support |
| R6 | SAP BTP – Multi-Region Redundant Setup (shared responsibility, what to mirror) | https://help.sap.com/docs/btp/sap-btp-multi-region-guide/multi-region-redundant-setup |
| R7 | SAP BTP – Configure Subaccount Pairs | https://help.sap.com/docs/btp/sap-btp-multi-region-guide/configure-subaccount-pairs |
| R8 | SAP BTP – Region Pairs | https://help.sap.com/docs/btp/sap-btp-multi-region-guide/btp-multi-region-pairs |
| R9 | SAP BTP Multi-Region – Basic Concepts (service-instance pairs, failover levels) | https://help.sap.com/docs/btp/sap-btp-multi-region-guide/btp-multi-region-basic-concepts |
| R10 | Multi-Region DR with SAP HANA Cloud Multitenancy (overview, rules and restrictions, setup) | https://help.sap.com/docs/hana-cloud/sap-hana-cloud-multitenancy/rules-and-restrictions-for-multi-region-disaster-recovery-with-multitenancy · https://help.sap.com/docs/hana-cloud/sap-hana-cloud-multitenancy/set-up-for-multi-region-disaster-recovery-with-multitenancy |
| R11 | Trigger Failover for Multi-Region DR with Multitenancy · Configure Database Tenants After Failover | https://help.sap.com/docs/hana-cloud/sap-hana-cloud-multitenancy/trigger-failover-for-multi-region-disaster-recovery-with-multitenancy · https://help.sap.com/docs/hana-cloud/sap-hana-cloud-multitenancy/configure-database-tenants-after-failover |
| R12 | CAP – Deploy Multitenant SaaS Applications (subscriber subaccount must be in the provider's region) | https://cap.cloud.sap/docs/guides/multitenancy/ |
| R13 | SAP BTP – Configure Subaccount Pairs Using the BTP CLI | https://help.sap.com/docs/btp/sap-btp-multi-region-guide/how-to-create-multi-region-setup-on-btp |
| R14 | CAP – Multitenancy guide, section "SAP HANA TMS v2" (mta resource, `database_id`, `hana_tenant_prefix`, migration from Service Manager); MTX Services Reference | https://cap.cloud.sap/docs/guides/multitenancy/#sap-hana-tms-v2 · https://cap.cloud.sap/docs/guides/multitenancy/mtxs |
| R15 | Migrate a Schema or an HDI Container to a Database Tenant (`sourceInstanceID` / `sourceContainerName`) | https://help.sap.com/docs/hana-cloud/sap-hana-cloud-multitenancy/migrate-schema-or-hdi-container-to-database-tenant |
| R16 | Prepare Database Tenants for Multi-Region DR · Access the Tenant Management Service REST API | https://help.sap.com/docs/hana-cloud/sap-hana-cloud-multitenancy/prepare-database-tenants-for-multi-region-disaster-recovery · https://help.sap.com/docs/hana-cloud/sap-hana-cloud-multitenancy/access-tenant-management-service-rest-api |
| R17 | SAP BTP – An Example of Multi-Region CAP Application (single-tenant; HDI `dr_setup` pairing, `--no-start`, no db-deployer on the secondary) · Configure Service Instance Pairs · Trigger a Failover to the Paired Region | https://help.sap.com/docs/btp/sap-btp-multi-region-guide/example-of-multi-region-cap-application · https://help.sap.com/docs/btp/sap-btp-multi-region-guide/configure-service-instance-pairs · https://help.sap.com/docs/btp/sap-btp-multi-region-guide/how-to-manage-multi-region-subaccounts-pairing-using-cockpit |
| R18 | SAP Architecture Center – Multi-Region HA/DR Resiliency for SAP BTP · SAP BTP Multi-Region Guide | https://architecture.learning.sap.com/docs/ref-arch/bbfc34 · https://help.sap.com/docs/btp/sap-btp-multi-region-guide/is-this-guide-for-you |
| R19 | `@sap/cds-mtxs` 4.2.3 source (`srv/plugins/hana/srv-mgr-v2.js`, `tms.js`, `hdi-ctnr-mgr.js`): how tenant containers are looked up by label `tenant_id` | `node_modules/@sap/cds-mtxs` in this repo |

The SAP Help pages were read on 2026-12-16. Multi-region DR for HANA Cloud multitenancy was introduced with HANA Cloud QRC 3/2026, so re-check these pages for changes before implementing.
