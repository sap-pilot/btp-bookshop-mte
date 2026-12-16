# btp-bookshop-mte

A minimal **multi-tenant (SaaS)** version of the [capire/bookshop](https://github.com/capire/bookshop) sample for **SAP BTP Cloud Foundry**, built with CAP and `@sap/cds-mtxs`.

- It builds into an MTA archive (`mbt build`) and deploys with `cf deploy`.
- It registers with the **SaaS Provisioning service** (`saas-registry`), so consumer subaccounts can subscribe to it.
- **When a tenant subscribes:**
  1. The sidecar creates the route `https://<subdomain>-<approuter-host>.<domain>` through the **CF API** and maps it to the approuter.
  2. cds-mtxs creates an HDI container for the tenant, deploys the bookshop model into it, and loads the **initial content** from `db/data/*.csv` (authors, books, translations, genres, currencies).
- **When a tenant unsubscribes:**
  1. The sidecar deletes the subscriber's route through the CF API.
  2. cds-mtxs drops the tenant's HDI container.

The sidecar calls the CF API through the BTP destination **`BTP_CFAPI`**.

## Architecture

```
                         ┌────────────────────────── CF space ──────────────────────────┐
 subscriber browser ───► │ btp-bookshop-mte (approuter)  ──srv-api──►  btp-bookshop-mte-srv │
 <sub>-<host>.<domain>   │   TENANT_HOST_PATTERN ^(.*)-<host>.<domain>         │            │
                         │                                                     ▼            │
 SaaS registry ────────► │ btp-bookshop-mte-mtx (sidecar)  ──► service-manager (HDI / tenant)│
   subscribe/unsubscribe │   server.js → srv/cf-routes.js ──► destination BTP_CFAPI ──► CF API│
                         └───────────────────────────────────────────────────────────────────┘
```

| Path | Purpose |
|---|---|
| `db/`, `srv/`, `app/vue/` | Bookshop model, services and Vue UI, taken from capire/bookshop. |
| `db/data/sap.common-Currencies.csv` | Replaces upstream `db/init.js`, so every tenant also gets currencies. |
| `mtx/sidecar/package.json` | MTX sidecar (`cds.xt.*` services). |
| `mtx/sidecar/server.js` | Hooks into `cds.xt.SaasProvisioningService`: `UPDATE tenant` (subscribe) and `DELETE tenant` (unsubscribe). |
| `mtx/sidecar/srv/cf-routes.js` | Small CF V3 API client: looks up the domain and app, then creates, maps or deletes the route. |
| `app/router/` | Approuter. The UI is copied into `app/router/resources` at build time (`npm run build:ui`). |
| `xs-security.json` | `mtcallback` scope for the SaaS registry, plus an `Admin` role template (`AdminService` needs `admin`). |
| `mta.yaml` | Modules (`srv`, `mtx`, approuter) and services (`xsuaa`, `service-manager`, `destination`, `saas-registry`). |

### Subscription behaviour

- **Subscribe:** the route is created *before* the tenant database is deployed. If the route cannot be created, the subscription fails and shows the CF API error in the cockpit. Route creation is idempotent: if the route already exists, it is reused and only mapped if needed.
- **Unsubscribe:** if route clean-up fails, the error is logged and the unsubscription continues, so a tenant can always be removed. The subdomain comes from the request or, if missing, from the tenant metadata that cds-mtxs stored at subscription.
- **Redeploys:** the approuter uses `keep-existing-routes: true`, so redeploying the MTA keeps the tenant routes.
- **Running outside CF:** when there is no `VCAP_APPLICATION`, the route steps are skipped and only logged.

## Prerequisites

- **Tools:** Node.js 22+, the [Cloud MTA Build Tool](https://sap.github.io/cloud-mta-build-tool/) (`npm i -g mbt`), and the cf CLI with the [MultiApps plugin](https://github.com/cloudfoundry/multiapps-cli-plugin).
- **Provider subaccount entitlements:**
  - SAP HANA Cloud: a running instance, mapped to the space or the subaccount.
  - SAP HANA Schemas & HDI Containers / Service Manager: plan `container`.
  - Authorization & Trust Management (xsuaa): plan `application`.
  - SaaS Provisioning (`saas-registry`): plan `application`.
  - Destination: plan `lite`.

### Destination `BTP_CFAPI`

Create this destination in the **provider subaccount** (*Connectivity → Destinations*). The sidecar reads it with its own destination-service binding, in the provider context:

| Property | Value |
|---|---|
| Name | `BTP_CFAPI` |
| Type | `HTTP` |
| URL | `https://api.cf.<region>.hana.ondemand.com` (see `cf api`) |
| Proxy Type | `Internet` |
| Authentication | `OAuth2Password` |
| User / Password | Technical platform user that has the **Space Developer** role in the deployment space |
| Client ID | `cf` |
| Client Secret | *(empty)* |
| Token Service URL | `https://login.cf.<region>.hana.ondemand.com/oauth/token` |

- **Technical user:** use a user from SAP ID service or from a custom IdP that allows the password grant, with no 2FA.
- **Region:** for example, `eu10` gives `api.cf.eu10.hana.ondemand.com` and `login.cf.eu10.hana.ondemand.com`. For extension landscapes such as `eu10-004`, use the matching hosts.
- **Different destination name:** change `CF_API_DESTINATION` in `mta.yaml`.

## Build & deploy

```sh
npm install
npm run build          # = mbt build → mta_archives/btp-bookshop-mte.mtar
cf login ...
npm run deploy         # = cf deploy mta_archives/btp-bookshop-mte.mtar
# or both in one go:
npm run bd             # = npm run build && npm run deploy
```

### Subscribe

1. In a **consumer subaccount** of the same global account, open *Instances and Subscriptions → Create → "Bookshop MTE"*.
2. When the subscription finishes, these things exist:
   - `cf routes` shows `<subdomain>-<org>-<space>-btp-bookshop-mte.<domain>`, mapped to `btp-bookshop-mte`.
   - The tenant has its own HDI container, already loaded with the bookshop data.
   - *Go to Application* opens `https://<subdomain>-<approuter-host>.<domain>/app/vue/index.html`.
3. To use the `AdminService` (`/admin`, `/rest/admin`), create a role collection in the consumer subaccount with the **Admin** role template of this app, and assign it to the users who need it.

### Current user, log off / switch user

The top bar shows the logged-in user as **`email (identity provider)`**, for example `jane.doe@example.com (sap.default)`. `sap.default` is SAP ID service; `sap.custom` or your own origin key means IAS or another IdP.

Clicking the user button opens a modal with these details:

- user ID, name and email
- identity provider (the token's `origin`)
- tenant zone ID and subdomain
- roles
- login time and token expiry

The modal has two buttons:

- **Log off** calls the approuter's central logout endpoint `/do/logout` (configured in `app/router/xs-app.json`). This ends both the approuter session and the XSUAA/IdP session. It then redirects to the public page `/app/vue/logout.html`, which offers *Log in again*. The top bar has a **Log off** button too.
- **Switch user** logs off the same way with `?switch=1`. The logoff page then goes straight back to the app, which shows the login page so you can sign in as a different user.

The details come from `GET /rest/user/me` (`srv/user-service.cds`), which reads the XSUAA token that the approuter forwards to the CAP service.

With `cds watch`, the bar shows mocked users with IdP `mocked`. There's no approuter in that setup, so the log off buttons are hidden.

### Manage inventory (admins)

Users with the `admin` role see two tabs, **Shop** and **Manage inventory**. A user's roles are listed in the user popup. The inventory tab is an editable table of all books, and it uses the `AdminService` REST API (`/rest/admin`):

- **Edit:** change title, author, genre, stock, price or currency inline. Changed rows are highlighted; **Save** stores them and **↺** discards the changes.
- **Restock:** **+10** adds 10 to a book's stock and saves straight away.
- **Add book:** fill in the last row and click **Add book**. The ID is assigned automatically by `srv/admin-service.js`.
- **Delete:** **✕** deletes a book, after a confirmation.
- **Filter:** filter by title or author, or show only books with low stock (< 5).

The server validates every change, and errors appear under the row. The rules are in `srv/admin-constraints.cds`: price must be between 1 and 111, stock must be ≥ 0, and the author must exist. The shop list refreshes automatically after each change.

Locally (`cds watch`), log in as `alice` (admin) to see the tab. `fred` has no admin role.

### Unsubscribe

Delete the subscription in the consumer subaccount. This deletes the route and drops the tenant's HDI container.

### Undeploy

Unsubscribe all tenants first, then run:

```sh
npm run undeploy
```

## Local development

```sh
npm install
cds watch                       # single-tenant, in-memory SQLite, mocked auth
```

To test multitenancy locally, use two terminals:

```sh
cd mtx/sidecar && npm install && cd -
cds watch mtx/sidecar           # terminal 1: sidecar on :4005
cds watch --profile with-mtx    # terminal 2: app on :4004
cds subscribe t1 --to http://localhost:4005 -u yves:
```

To exercise the subscription hooks exactly as the SaaS registry calls them, call the provisioning API directly:

```sh
curl -u yves: -X PUT http://localhost:4005/-/cds/saas-provisioning/tenant/t2 \
  -H 'content-type: application/json' -H 'prefer: respond-sync' \
  -d '{"subscribedTenantId":"t2","subscribedSubdomain":"acme","eventType":"CREATE"}'
curl -u yves: -X DELETE http://localhost:4005/-/cds/saas-provisioning/tenant/t2 -H 'prefer: respond-sync'
```

Outside CF, the route steps are skipped. To run them against a real or mocked CF API, set these environment variables on the sidecar:

- `VCAP_APPLICATION='{"space_id":"<space-guid>"}'`
- `APPROUTER_APP_NAME`, `APPROUTER_HOST`, `APPROUTER_DOMAIN`
- `destinations='[{"name":"BTP_CFAPI","url":"…"}]'` — the SAP Cloud SDK reads this for local destinations.
