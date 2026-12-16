const cds = require('@sap/cds')

module.exports = class UserService extends cds.ApplicationService { init() {

  this.on ('me', req => {
    const { user } = req
    // JWT payload of the XSUAA token (not present with mocked auth)
    const jwt = user.authInfo?.token?.payload ?? {}
    const time = s => s ? new Date(s * 1000).toISOString() : undefined
    const roles = Array.isArray(user.roles) ? user.roles : Object.keys(user.roles ?? {})
    return {
      id: user.id,
      name: [jwt.given_name, jwt.family_name].filter(Boolean).join(' ') || undefined,
      email: jwt.email ?? (user.id?.includes('@') ? user.id : undefined),
      origin: jwt.origin ?? (jwt.zid ? undefined : 'mocked'),
      tenant: req.tenant ?? jwt.zid,
      subdomain: jwt.ext_attr?.zdn,
      roles: roles.filter(r => r !== 'authenticated-user' && r !== 'any'),
      loginTime: time(jwt.auth_time),
      expiresAt: time(jwt.exp),
    }
  })

  return super.init()
}}
