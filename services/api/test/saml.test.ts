import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { SignedXml } from 'xml-crypto';
import { makeApp, makeTenant, login, client } from './helpers.js';
import { closePool, withTenant } from '../src/db/pool.js';
import { mapProfile, parseIdpMetadata, safeNextPath } from '../src/auth/saml.js';

const IDP = 'https://idp.example.test/saml';
const SSO_URL = 'https://idp.example.test/sso';

function makeKeyPair(dir: string, name: string) {
  const key = join(dir, `${name}.key`); const crt = join(dir, `${name}.crt`);
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', crt, '-days', '2', '-subj', `/CN=${name}`], { stdio: 'ignore' });
  return { key: readFileSync(key, 'utf8'), cert: readFileSync(crt, 'utf8') };
}

const iso = (offsetMs = 0) => new Date(Date.now() + offsetMs).toISOString();

function samlResponse(o: { acs: string; audience: string; inResponseTo: string; email: string; nameId?: string; assertionId?: string; key: string }) {
  const aid = o.assertionId ?? `_a${Math.random().toString(16).slice(2)}`;
  const xml = `<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="_r${Math.random().toString(16).slice(2)}" Version="2.0" IssueInstant="${iso()}" Destination="${o.acs}" InResponseTo="${o.inResponseTo}">`
    + `<saml:Issuer>${IDP}</saml:Issuer><samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"/></samlp:Status>`
    + `<saml:Assertion ID="${aid}" Version="2.0" IssueInstant="${iso()}"><saml:Issuer>${IDP}</saml:Issuer>`
    + `<saml:Subject><saml:NameID Format="urn:oasis:names:tc:SAML:2.0:nameid-format:persistent">${o.nameId ?? 'user-123'}</saml:NameID>`
    + `<saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer"><saml:SubjectConfirmationData NotOnOrAfter="${iso(300_000)}" Recipient="${o.acs}" InResponseTo="${o.inResponseTo}"/></saml:SubjectConfirmation></saml:Subject>`
    + `<saml:Conditions NotBefore="${iso(-60_000)}" NotOnOrAfter="${iso(300_000)}"><saml:AudienceRestriction><saml:Audience>${o.audience}</saml:Audience></saml:AudienceRestriction></saml:Conditions>`
    + `<saml:AuthnStatement AuthnInstant="${iso()}" SessionIndex="_s1"><saml:AuthnContext><saml:AuthnContextClassRef>urn:oasis:names:tc:SAML:2.0:ac:classes:Password</saml:AuthnContextClassRef></saml:AuthnContext></saml:AuthnStatement>`
    + `<saml:AttributeStatement><saml:Attribute Name="email"><saml:AttributeValue>${o.email}</saml:AttributeValue></saml:Attribute>`
    + `<saml:Attribute Name="displayName"><saml:AttributeValue>Alice Example</saml:AttributeValue></saml:Attribute></saml:AttributeStatement>`
    + `</saml:Assertion></samlp:Response>`;
  const sig = new SignedXml({
    privateKey: o.key,
    canonicalizationAlgorithm: 'http://www.w3.org/2001/10/xml-exc-c14n#',
    signatureAlgorithm: 'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256'
  });
  sig.addReference({
    xpath: "//*[local-name(.)='Assertion']",
    transforms: ['http://www.w3.org/2000/09/xmldsig#enveloped-signature', 'http://www.w3.org/2001/10/xml-exc-c14n#'],
    digestAlgorithm: 'http://www.w3.org/2001/04/xmlenc#sha256'
  });
  sig.computeSignature(xml, { location: { reference: "//*[local-name(.)='Assertion']/*[local-name(.)='Issuer']", action: 'after' } });
  return sig.getSignedXml();
}

let app: FastifyInstance;
let T: Awaited<ReturnType<typeof makeTenant>>;
let admin: ReturnType<typeof client>;
let dir: string;
let idp: { key: string; cert: string };
let rogue: { key: string; cert: string };
let acs: string;
let audience: string;

function metadata(cert: string) {
  const body = cert.replace(/-----(BEGIN|END) CERTIFICATE-----|\s/g, '');
  return `<?xml version="1.0"?><md:EntityDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata" xmlns:ds="http://www.w3.org/2000/09/xmldsig#" entityID="${IDP}">`
    + `<md:IDPSSODescriptor protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol"><md:KeyDescriptor use="signing"><ds:KeyInfo><ds:X509Data><ds:X509Certificate>${body}</ds:X509Certificate></ds:X509Data></ds:KeyInfo></md:KeyDescriptor>`
    + `<md:SingleSignOnService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST" Location="${SSO_URL}/post"/>`
    + `<md:SingleSignOnService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect" Location="${SSO_URL}"/></md:IDPSSODescriptor></md:EntityDescriptor>`;
}

/** Starts a sign-in and returns the AuthnRequest ID and the browser-binding cookie. */
async function startLogin(next = '/agents') {
  const r = await app.inject({ url: `/v1/auth/saml/${T.slug}/login?next=${encodeURIComponent(next)}` });
  expect(r.statusCode).toBe(302);
  const loc = new URL(r.headers.location as string);
  expect(loc.origin + loc.pathname).toBe(SSO_URL);
  const reqXml = inflateRawSync(Buffer.from(loc.searchParams.get('SAMLRequest')!, 'base64')).toString();
  const id = /ID="([^"]+)"/.exec(reqXml)![1];
  const cookie = r.cookies.find((c) => c.name === 'platform_saml_binding')!;
  expect(cookie.httpOnly).toBe(true);
  return { id, cookie: `${cookie.name}=${cookie.value}`, reqXml };
}

async function postAcs(xml: string) {
  return app.inject({
    method: 'POST', url: `/v1/auth/saml/${T.slug}/acs`,
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    payload: new URLSearchParams({ SAMLResponse: Buffer.from(xml).toString('base64'), RelayState: '' }).toString()
  });
}

const fragment = (loc: string) => new URLSearchParams(new URL(loc).hash.slice(1));

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'saml-test-'));
  idp = makeKeyPair(dir, 'idp');
  rogue = makeKeyPair(dir, 'rogue');
  app = await makeApp();
  T = await makeTenant();
  admin = client(app, await login(app, T.slug, T.email));
});
afterAll(async () => { await app.close(); await closePool(); rmSync(dir, { recursive: true, force: true }); });

describe('SAML single sign-on', () => {
  it('parses IdP metadata and rejects DOCTYPE payloads', async () => {
    const m = parseIdpMetadata(metadata(idp.cert));
    expect(m.entity_id).toBe(IDP);
    expect(m.sso_url).toBe(SSO_URL);
    expect(m.certs).toHaveLength(1);
    expect(() => parseIdpMetadata(`<!DOCTYPE x [<!ENTITY e SYSTEM "file:///etc/passwd">]>${metadata(idp.cert)}`)).toThrow(/DOCTYPE/);
  });

  it('lets a tenant admin configure SAML and advertises it on the sign-in screen', async () => {
    const parsed = await admin.post('/v1/admin/saml/parse-metadata', { xml: metadata(idp.cert) });
    expect(parsed.status).toBe(200);
    expect((await admin.put('/v1/admin/saml', { enabled: true, idp_sso_url: SSO_URL, idp_certs: [] })).status).toBe(400);
    const saved = await admin.put('/v1/admin/saml', { enabled: true, label: 'Okta SAML', ...parsed.body, default_role: 'viewer' });
    expect(saved.status).toBe(200);
    expect(saved.body.idp_certs[0].fingerprint_sha256).toMatch(/:/);
    acs = saved.body.acs_url; audience = saved.body.sp_entity_id;
    const cfg = (await app.inject({ url: `/v1/auth/config?tenant=${T.slug}` })).json();
    expect(cfg.saml).toEqual({ label: 'Okta SAML', login_url: `/v1/auth/saml/${T.slug}/login` });
    const md = await app.inject({ url: `/v1/auth/saml/${T.slug}/metadata` });
    expect(md.statusCode).toBe(200);
    expect(md.body).toContain(acs);
    expect(md.body).toContain(`entityID="${audience}"`);
  });

  it('signs a user in end to end and provisions them with the default role', async () => {
    const { id, cookie } = await startLogin('/agents');
    const r = await postAcs(samlResponse({ acs, audience, inResponseTo: id, email: 'alice@corp.example', key: idp.key }));
    expect(r.statusCode).toBe(303);
    const code = fragment(r.headers.location as string).get('saml_code');
    expect(code).toBeTruthy();
    const noCookie = await app.inject({ method: 'POST', url: '/v1/auth/saml/exchange', payload: { code } });
    expect(noCookie.statusCode).toBe(401);
    const ok = await app.inject({ method: 'POST', url: '/v1/auth/saml/exchange', payload: { code }, headers: { cookie } });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().next).toBe('/agents');
    const me = await client(app, ok.json().access_token).get('/v1/me');
    expect(me.body.email).toBe('alice@corp.example');
    expect(me.body.display_name).toBe('Alice Example');
    expect(me.body.roles).toEqual([{ role: 'viewer', bu_ids: null }]);
    // The code is single use.
    expect((await app.inject({ method: 'POST', url: '/v1/auth/saml/exchange', payload: { code }, headers: { cookie } })).statusCode).toBe(401);
    const u = await withTenant(T.tenantId, (db) => db.query(`SELECT auth_provider, external_id FROM app_user WHERE email = 'alice@corp.example'`));
    expect(u.rows[0]).toEqual({ auth_provider: 'saml', external_id: 'saml:user-123' });
  });

  it('rejects a code redeemed from a different browser', async () => {
    const { id } = await startLogin();
    const other = await startLogin();
    const r = await postAcs(samlResponse({ acs, audience, inResponseTo: id, email: 'alice@corp.example', key: idp.key }));
    const code = fragment(r.headers.location as string).get('saml_code');
    const res = await app.inject({ method: 'POST', url: '/v1/auth/saml/exchange', payload: { code }, headers: { cookie: other.cookie } });
    expect(res.statusCode).toBe(401);
  });

  it('rejects replayed, forged, tampered and unsolicited responses', async () => {
    const a = await startLogin();
    const good = samlResponse({ acs, audience, inResponseTo: a.id, email: 'alice@corp.example', key: idp.key });
    expect(fragment((await postAcs(good)).headers.location as string).get('saml_code')).toBeTruthy();
    // Replay of an accepted response.
    expect(fragment((await postAcs(good)).headers.location as string).get('saml_error')).toBeTruthy();

    // Signed by a key the tenant does not trust.
    const b = await startLogin();
    const forged = await postAcs(samlResponse({ acs, audience, inResponseTo: b.id, email: 'alice@corp.example', key: rogue.key }));
    expect(fragment(forged.headers.location as string).get('saml_error')).toMatch(/signature/);

    // Email changed after signing.
    const c = await startLogin();
    const tampered = samlResponse({ acs, audience, inResponseTo: c.id, email: 'alice@corp.example', key: idp.key })
      .replace('alice@corp.example', `${T.email}`);
    expect(fragment((await postAcs(tampered)).headers.location as string).get('saml_error')).toBeTruthy();

    // IdP-initiated or forged InResponseTo.
    const unsolicited = await postAcs(samlResponse({ acs, audience, inResponseTo: '_not-ours', email: 'alice@corp.example', key: idp.key }));
    expect(fragment(unsolicited.headers.location as string).get('saml_error')).toBeTruthy();

    // Wrong audience.
    const d = await startLogin();
    const wrongAud = await postAcs(samlResponse({ acs, audience: 'https://other-sp.example', inResponseTo: d.id, email: 'alice@corp.example', key: idp.key }));
    expect(fragment(wrongAud.headers.location as string).get('saml_error')).toBeTruthy();
  });

  it('never signs in to a local break-glass account by email', async () => {
    const { id } = await startLogin();
    const r = await postAcs(samlResponse({ acs, audience, inResponseTo: id, email: T.email, nameId: 'attacker-1', key: idp.key }));
    expect(fragment(r.headers.location as string).get('saml_error')).toMatch(/local account/);
  });

  it('allows SSO-only sign-in once SAML is ready', async () => {
    const r = await admin.put('/v1/admin/sso', { enabled: false, local_auth_enabled: false });
    expect(r.status).toBe(200);
    expect((await app.inject({ url: `/v1/auth/config?tenant=${T.slug}` })).json().local_auth).toBe(false);
    // Disabling SAML now would lock everyone out.
    const parsed = parseIdpMetadata(metadata(idp.cert));
    const off = await admin.put('/v1/admin/saml', { enabled: false, idp_sso_url: SSO_URL, idp_certs: parsed.certs });
    expect(off.status).toBe(400);
  });

  it('maps attributes and keeps redirects on-site', () => {
    expect(mapProfile({ issuer: IDP, nameID: 'bob@corp.example', nameIDFormat: 'urn:oasis:names:tc:SAML:2.0:nameid-format:transient' } as any, { email_attribute: null, name_attribute: null }))
      .toEqual({ email: 'bob@corp.example', name: 'bob@corp.example', externalId: null });
    expect(safeNextPath('//evil.example')).toBe('/');
    expect(safeNextPath('https://evil.example')).toBe('/');
    expect(safeNextPath('/agents?x=1')).toBe('/agents?x=1');
  });
});
