/**
 * Tells the UI who is logged in (incl. the identity provider), so users can
 * see which account is active before logging off / switching user.
 */
@requires: 'authenticated-user'
@rest service UserService {
  type UserInfo {
    id        : String;
    name      : String;
    email     : String;
    origin    : String; // identity provider, e.g. sap.default (SAP ID service), sap.custom (IAS)
    tenant    : String;
    subdomain : String;
    roles     : array of String;
    loginTime : Timestamp;
    expiresAt : Timestamp;
  }
  function me() returns UserInfo;
}
