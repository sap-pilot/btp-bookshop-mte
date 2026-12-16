/**
 * Custom server for the MTX sidecar: hooks into the SaaS provisioning
 * service to manage the subscriber's CF route.
 *
 * - subscribe   → create route <subdomain>-<approuter-host>.<domain>, then let
 *                 cds-mtxs create the tenant's HDI container and deploy the
 *                 model and the initial bookshop content (db/data/*.csv)
 * - unsubscribe → delete the route, then let cds-mtxs drop the tenant container
 */
const cds = require('@sap/cds')
const { createRoute, deleteRoute } = require('./srv/cf-routes')
const LOG = cds.log('mtx-routes')

/** The subdomain stored by cds-mtxs at subscription time */
async function subdomainOf (tenant) {
  const { t0 = 't0' } = cds.env.requires.multitenancy ?? {}
  const one = await cds.tx({ tenant: t0 }, tx =>
    tx.run(SELECT.one.from('cds.xt.Tenants', { ID: tenant }).columns('metadata'))
  )
  return JSON.parse(one?.metadata ?? '{}').subscribedSubdomain
}

cds.on('served', async () => {
  const sps = await cds.connect.to('cds.xt.SaasProvisioningService')

  sps.prepend(() => {

    // Subscription (PUT /-/cds/saas-provisioning/tenant/:tenantId)
    sps.on('UPDATE', 'tenant', async (req, next) => {
      const { subscribedSubdomain: subdomain, subscribedTenantId: tenant } = req.data
      LOG.info('subscribing tenant', tenant, 'with subdomain', subdomain)
      // Fails the subscription if the route cannot be created
      await createRoute(subdomain)
      return next() // → HDI container + schema + CSV content for the tenant
    })

    // Unsubscription (DELETE /-/cds/saas-provisioning/tenant/:tenantId)
    sps.on('DELETE', 'tenant', async (req, next) => {
      const tenant = req.data?.subscribedTenantId ?? req.params?.[0]?.subscribedTenantId ?? req.params?.[0]
      try {
        const subdomain = req.data?.subscribedSubdomain ?? await subdomainOf(tenant)
        LOG.info('unsubscribing tenant', tenant, 'with subdomain', subdomain)
        if (subdomain) await deleteRoute(subdomain)
        else LOG.warn('no subdomain known for tenant', tenant, '- route not deleted')
      } catch (e) {
        // Never block an unsubscription because of a route clean-up problem
        LOG.error('failed to delete route for tenant', tenant, e)
      }
      return next() // → drop tenant HDI container
    })
  })
})

module.exports = cds.server
