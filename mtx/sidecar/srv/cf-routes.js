/**
 * Minimal Cloud Foundry V3 API client to manage the per-subscriber route
 * `<subdomain>-<approuter-host>.<domain>` pointing to the approuter app.
 *
 * The CF API is reached through the BTP destination `BTP_CFAPI`
 * (OAuth2Password, technical user with Space Developer role), see README.md.
 */
const cds = require('@sap/cds')
const { executeHttpRequest } = require('@sap-cloud-sdk/http-client')
const LOG = cds.log('cf-routes')

const {
  CF_API_DESTINATION = 'BTP_CFAPI',
  APPROUTER_APP_NAME,
  APPROUTER_HOST,
  APPROUTER_DOMAIN,
} = process.env

const enabled = () => !!process.env.VCAP_APPLICATION

/** Call the CF API via the destination; returns the response body */
async function cf (method, url, data) {
  try {
    const res = await executeHttpRequest(
      { destinationName: CF_API_DESTINATION },
      { method, url, data, headers: { 'content-type': 'application/json' } },
      { fetchCsrfToken: false }
    )
    return res.data
  } catch (e) {
    const details = e.response?.data?.errors?.map(x => x.detail).join('; ') || e.message
    throw new Error(`CF API ${method} ${url} failed: ${details}`, { cause: e })
  }
}

const query = params => new URLSearchParams(params).toString()

/** Resolves (and caches) the GUIDs of space, domain and approuter app */
let _targets
async function targets () {
  if (_targets) return _targets
  if (!APPROUTER_APP_NAME || !APPROUTER_HOST || !APPROUTER_DOMAIN)
    throw new Error('APPROUTER_APP_NAME, APPROUTER_HOST and APPROUTER_DOMAIN must be set (see mta.yaml)')
  // The sidecar runs in the same space as the approuter
  const { space_id: space } = JSON.parse(process.env.VCAP_APPLICATION)
  const [domains, apps] = await Promise.all([
    cf('GET', `/v3/domains?${query({ names: APPROUTER_DOMAIN })}`),
    cf('GET', `/v3/apps?${query({ names: APPROUTER_APP_NAME, space_guids: space })}`),
  ])
  const domain = domains.resources[0]?.guid
  const app = apps.resources[0]?.guid
  if (!domain) throw new Error(`CF domain '${APPROUTER_DOMAIN}' not found`)
  if (!app) throw new Error(`CF app '${APPROUTER_APP_NAME}' not found in space ${space}`)
  return _targets = { space, domain, app }
}

/** The host name of a subscriber's route, matching TENANT_HOST_PATTERN / SUBSCRIPTION_URL */
const hostFor = subdomain => `${subdomain}-${APPROUTER_HOST}`.toLowerCase()

async function findRoute (host) {
  const { space, domain } = await targets()
  const routes = await cf('GET', `/v3/routes?${query({ hosts: host, domain_guids: domain, space_guids: space })}`)
  return routes.resources[0]
}

/** Creates the route for a subscriber and maps it to the approuter (idempotent) */
async function createRoute (subdomain) {
  if (!enabled()) return LOG.info('not running on Cloud Foundry, skipping route creation for', subdomain)
  const host = hostFor(subdomain)
  const { space, domain, app } = await targets()

  let route = await findRoute(host)
  if (route) LOG.info('route already exists:', route.url)
  else {
    route = await cf('POST', '/v3/routes', {
      host,
      relationships: {
        space: { data: { guid: space } },
        domain: { data: { guid: domain } },
      },
    })
    LOG.info('created route', route.url)
  }

  const { destinations } = await cf('GET', `/v3/routes/${route.guid}/destinations`)
  if (!destinations.some(d => d.app.guid === app)) {
    await cf('POST', `/v3/routes/${route.guid}/destinations`, { destinations: [{ app: { guid: app } }] })
    LOG.info('mapped route', route.url, 'to app', APPROUTER_APP_NAME)
  }
  return route.url
}

/** Deletes the route of a subscriber, if it exists */
async function deleteRoute (subdomain) {
  if (!enabled()) return LOG.info('not running on Cloud Foundry, skipping route deletion for', subdomain)
  const route = await findRoute(hostFor(subdomain))
  if (!route) return LOG.info('no route to delete for', subdomain)
  await cf('DELETE', `/v3/routes/${route.guid}`) // async job on CF side (202 Accepted)
  LOG.info('deleted route', route.url)
}

module.exports = { createRoute, deleteRoute, hostFor }
