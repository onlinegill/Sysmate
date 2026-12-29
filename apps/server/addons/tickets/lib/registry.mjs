// Clean-room pluggable ticket provider registry for Sysmate (Apache-2.0).
// Every provider implements the same contract:
//   { id, label, docs, authHint, list(cfg, opts), get(cfg, id), reply(cfg, id, text, signature),
//     note(cfg, id, text), setStatus(cfg, id, status) }

import { basicAuth, normalizeBaseUrl, normalizeTicket, safeFetchJson, withQuery } from "./http.mjs";

const str = (v) => (v === undefined || v === null ? "" : String(v)).trim();
const appendSig = (body, sig) => (sig ? `${body.trim()}\n\n${sig.trim()}` : body.trim());
const statusIsOpen = (s) => !/closed|resolved|solved|done|complete|cancel/i.test(String(s || ""));

// Cache OAuth tokens per provider+origin+clientId
const tokenCache = new Map();
async function oauthToken(key, url, bodyParams, fetchImpl) {
  const hit = tokenCache.get(key);
  if (hit && Date.now() < hit.expiresAt - 30_000) return hit.token;
  const data = await safeFetchJson(url, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(bodyParams).toString(),
    fetchImpl,
  });
  const token = data?.access_token;
  if (!token) throw new Error("OAuth endpoint returned no access_token.");
  tokenCache.set(key, { token, expiresAt: Date.now() + Number(data?.expires_in || 300) * 1000 });
  return token;
}

const halopsa = {
  id: "halopsa",
  label: "HaloPSA",
  docs: "https://halopsa.com/apidoc/",
  authHint: "Set TICKETS_BASE_URL, TICKETS_USERNAME (client_id), TICKETS_API_KEY (client_secret), optional TICKETS_INTEGRATION_CODE (tenant).",
  async _token(cfg, fetchImpl) {
    const base = normalizeBaseUrl(cfg.baseUrl);
    const tokenUrl = withQuery(`${base}/auth/token`, cfg.integrationCode ? { tenant: cfg.integrationCode } : {});
    return oauthToken(
      `halopsa:${base}:${cfg.username}`,
      tokenUrl,
      { grant_type: "client_credentials", client_id: cfg.username, client_secret: cfg.apiKey, scope: "all" },
      fetchImpl,
    );
  },
  async list(cfg, { search, openOnly = true, limit = 50 } = {}, fetchImpl) {
    const base = normalizeBaseUrl(cfg.baseUrl);
    const token = await this._token(cfg, fetchImpl);
    const data = await safeFetchJson(`${base}/api${withQuery("/Tickets", { search, open_only: openOnly || undefined, count: limit })}`, {
      headers: { Authorization: `Bearer ${token}` },
      fetchImpl,
    });
    const rows = Array.isArray(data?.tickets) ? data.tickets : Array.isArray(data) ? data : [];
    return rows.map((t) => normalizeTicket({
      id: t.id, number: t.id, title: t.summary, status: t.status_name ?? t.status_id,
      priority: t.priority_name ?? t.priority_id, customer: t.client_name, contact: t.user_name,
      email: t.user_emailaddress, updatedAt: t.lastactiondate ?? t.dateoccurred, url: `${base}/tickets?id=${t.id}`,
    }));
  },
  async get(cfg, id, fetchImpl) {
    const base = normalizeBaseUrl(cfg.baseUrl);
    const token = await this._token(cfg, fetchImpl);
    const t = await safeFetchJson(`${base}/api/Tickets/${encodeURIComponent(id)}?includedetails=true`, {
      headers: { Authorization: `Bearer ${token}` }, fetchImpl,
    });
    const actions = await safeFetchJson(`${base}/api/Actions?ticket_id=${encodeURIComponent(id)}`, {
      headers: { Authorization: `Bearer ${token}` }, fetchImpl,
    }).catch(() => ({ actions: [] }));
    const comments = (Array.isArray(actions?.actions) ? actions.actions : []).map((a) => ({
      author: str(a.who), internal: Boolean(a.hiddenfromuser), body: str(a.note), at: str(a.datetime),
    }));
    return {
      ticket: normalizeTicket({
        id: t.id, number: t.id, title: t.summary, status: t.status_name ?? t.status_id,
        priority: t.priority_name ?? t.priority_id, customer: t.client_name, contact: t.user_name,
        email: t.user_emailaddress, updatedAt: t.lastactiondate ?? t.dateoccurred, url: `${base}/tickets?id=${t.id}`,
      }),
      description: str(t.details),
      comments,
    };
  },
  async reply(cfg, id, text, signature, fetchImpl) {
    const base = normalizeBaseUrl(cfg.baseUrl);
    const token = await this._token(cfg, fetchImpl);
    return safeFetchJson(`${base}/api/Actions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify([{ ticket_id: Number(id) || id, note: appendSig(text, signature), hiddenfromuser: false, outcome: "Email User" }]),
      fetchImpl,
    });
  },
  async note(cfg, id, text, fetchImpl) {
    const base = normalizeBaseUrl(cfg.baseUrl);
    const token = await this._token(cfg, fetchImpl);
    return safeFetchJson(`${base}/api/Actions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify([{ ticket_id: Number(id) || id, note: text.trim(), hiddenfromuser: true }]),
      fetchImpl,
    });
  },
  async setStatus(cfg, id, status, fetchImpl) {
    const base = normalizeBaseUrl(cfg.baseUrl);
    const token = await this._token(cfg, fetchImpl);
    const statusId = Number(status);
    if (!Number.isFinite(statusId)) throw new Error("HaloPSA status update requires a numeric status_id.");
    return safeFetchJson(`${base}/api/Tickets`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify([{ id: Number(id) || id, status_id: statusId }]),
      fetchImpl,
    });
  },
};

const autotask = {
  id: "autotask",
  label: "Autotask PSA (Datto/Kaseya)",
  docs: "https://ww14.autotask.net/help/DeveloperHelp/Content/APIs/REST/REST_API_Home.htm",
  authHint: "Set TICKETS_BASE_URL (zone URL, e.g. https://webservices14.autotask.net), TICKETS_USERNAME (API user), TICKETS_API_KEY (secret), TICKETS_INTEGRATION_CODE (ApiIntegrationCode).",
  _headers(cfg) {
    return {
      UserName: cfg.username,
      Secret: cfg.apiKey,
      ApiIntegrationCode: cfg.integrationCode,
      "Content-Type": "application/json",
    };
  },
  async list(cfg, { search, openOnly = true, limit = 50 } = {}, fetchImpl) {
    const base = normalizeBaseUrl(cfg.baseUrl);
    const filter = openOnly
      ? [{ op: "noteq", field: "status", value: 5 }]
      : [{ op: "gte", field: "id", value: 0 }];
    if (search) filter.push({ op: "contains", field: "title", value: search });
    const data = await safeFetchJson(`${base}/atservicesrest/v1.0/Tickets/query`, {
      method: "POST",
      headers: this._headers(cfg),
      body: JSON.stringify({ MaxRecords: limit, filter }),
      fetchImpl,
    });
    const items = Array.isArray(data?.items) ? data.items : [];
    return items.map((t) => normalizeTicket({
      id: t.id, number: t.ticketNumber ?? t.id, title: t.title, status: t.status,
      priority: t.priority, customer: t.companyID, contact: t.contactID,
      updatedAt: t.lastActivityDate ?? t.createDate,
    }));
  },
  async get(cfg, id, fetchImpl) {
    const base = normalizeBaseUrl(cfg.baseUrl);
    const data = await safeFetchJson(`${base}/atservicesrest/v1.0/Tickets/${encodeURIComponent(id)}`, {
      headers: this._headers(cfg), fetchImpl,
    });
    const t = data?.item ?? data;
    const notesData = await safeFetchJson(`${base}/atservicesrest/v1.0/TicketNotes/query`, {
      method: "POST",
      headers: this._headers(cfg),
      body: JSON.stringify({ filter: [{ op: "eq", field: "ticketID", value: Number(id) || id }] }),
      fetchImpl,
    }).catch(() => ({ items: [] }));
    const comments = (Array.isArray(notesData?.items) ? notesData.items : []).map((n) => ({
      author: str(n.creatorResourceID), internal: n.publish === 2, body: str(n.description), at: str(n.createDateTime),
    }));
    return {
      ticket: normalizeTicket({
        id: t.id, number: t.ticketNumber ?? t.id, title: t.title, status: t.status,
        priority: t.priority, customer: t.companyID, contact: t.contactID,
        updatedAt: t.lastActivityDate ?? t.createDate,
      }),
      description: str(t.description),
      comments,
    };
  },
  async reply(cfg, id, text, signature, fetchImpl) {
    const base = normalizeBaseUrl(cfg.baseUrl);
    return safeFetchJson(`${base}/atservicesrest/v1.0/Tickets/${encodeURIComponent(id)}/Notes`, {
      method: "POST",
      headers: this._headers(cfg),
      body: JSON.stringify({ title: "Reply", description: appendSig(text, signature), noteType: 1, publish: 1 }),
      fetchImpl,
    });
  },
  async note(cfg, id, text, fetchImpl) {
    const base = normalizeBaseUrl(cfg.baseUrl);
    return safeFetchJson(`${base}/atservicesrest/v1.0/Tickets/${encodeURIComponent(id)}/Notes`, {
      method: "POST",
      headers: this._headers(cfg),
      body: JSON.stringify({ title: "Internal note", description: text.trim(), noteType: 1, publish: 2 }),
      fetchImpl,
    });
  },
  async setStatus(cfg, id, status, fetchImpl) {
    const base = normalizeBaseUrl(cfg.baseUrl);
    const code = Number(status);
    if (!Number.isFinite(code)) throw new Error("Autotask status update requires a numeric status ID.");
    return safeFetchJson(`${base}/atservicesrest/v1.0/Tickets`, {
      method: "PATCH",
      headers: this._headers(cfg),
      body: JSON.stringify({ id: Number(id) || id, status: code }),
      fetchImpl,
    });
  },
};

const connectwise = {
  id: "connectwise",
  label: "ConnectWise Manage / PSA",
  docs: "https://developer.connectwise.com/Products/ConnectWise_PSA/REST",
  authHint: "Set TICKETS_BASE_URL, TICKETS_USERNAME (company+publicKey), TICKETS_API_KEY (privateKey), TICKETS_INTEGRATION_CODE (clientId).",
  _headers(cfg) {
    return {
      Authorization: basicAuth(cfg.username, cfg.apiKey),
      clientId: cfg.integrationCode,
      "Content-Type": "application/json",
    };
  },
  async list(cfg, { search, openOnly = true, limit = 50 } = {}, fetchImpl) {
    const base = normalizeBaseUrl(cfg.baseUrl);
    const conds = [];
    if (openOnly) conds.push("closedFlag=false");
    if (search) conds.push(`summary like "*${search.replace(/"/g, "")}*"`);
    const url = `${base}/v4_6_release/apis/3.0${withQuery("/service/tickets", { conditions: conds.join(" and ") || undefined, pageSize: limit, orderBy: "lastUpdated desc" })}`;
    const rows = await safeFetchJson(url, { headers: this._headers(cfg), fetchImpl });
    return (Array.isArray(rows) ? rows : []).map((t) => normalizeTicket({
      id: t.id, number: t.id, title: t.summary, status: t.status?.name,
      priority: t.priority?.name, customer: t.company?.name, contact: t.contact?.name,
      email: t.contactEmailAddress, updatedAt: t._info?.lastUpdated,
    }));
  },
  async get(cfg, id, fetchImpl) {
    const base = normalizeBaseUrl(cfg.baseUrl);
    const t = await safeFetchJson(`${base}/v4_6_release/apis/3.0/service/tickets/${encodeURIComponent(id)}`, {
      headers: this._headers(cfg), fetchImpl,
    });
    const notes = await safeFetchJson(`${base}/v4_6_release/apis/3.0/service/tickets/${encodeURIComponent(id)}/notes`, {
      headers: this._headers(cfg), fetchImpl,
    }).catch(() => []);
    return {
      ticket: normalizeTicket({
        id: t.id, number: t.id, title: t.summary, status: t.status?.name,
        priority: t.priority?.name, customer: t.company?.name, contact: t.contact?.name,
        email: t.contactEmailAddress, updatedAt: t._info?.lastUpdated,
      }),
      description: str(notes?.[0]?.text ?? t.initialDescription),
      comments: (Array.isArray(notes) ? notes : []).map((n) => ({
        author: str(n.createdBy), internal: Boolean(n.internalAnalysisFlag && !n.detailDescriptionFlag),
        body: str(n.text), at: str(n.dateCreated),
      })),
    };
  },
  async reply(cfg, id, text, signature, fetchImpl) {
    const base = normalizeBaseUrl(cfg.baseUrl);
    return safeFetchJson(`${base}/v4_6_release/apis/3.0/service/tickets/${encodeURIComponent(id)}/notes`, {
      method: "POST",
      headers: this._headers(cfg),
      body: JSON.stringify({ text: appendSig(text, signature), detailDescriptionFlag: true, internalAnalysisFlag: false }),
      fetchImpl,
    });
  },
  async note(cfg, id, text, fetchImpl) {
    const base = normalizeBaseUrl(cfg.baseUrl);
    return safeFetchJson(`${base}/v4_6_release/apis/3.0/service/tickets/${encodeURIComponent(id)}/notes`, {
      method: "POST",
      headers: this._headers(cfg),
      body: JSON.stringify({ text: text.trim(), detailDescriptionFlag: false, internalAnalysisFlag: true }),
      fetchImpl,
    });
  },
  async setStatus(cfg, id, status, fetchImpl) {
    const base = normalizeBaseUrl(cfg.baseUrl);
    return safeFetchJson(`${base}/v4_6_release/apis/3.0/service/tickets/${encodeURIComponent(id)}`, {
      method: "PATCH",
      headers: this._headers(cfg),
      body: JSON.stringify([{ op: "replace", path: "/status/name", value: status }]),
      fetchImpl,
    });
  },
};

const syncro = {
  id: "syncro",
  label: "Syncro MSP",
  docs: "https://api-docs.syncromsp.com/",
  authHint: "Set TICKETS_BASE_URL (e.g. https://your-sub.syncromsp.com) and TICKETS_API_KEY.",
  _headers(cfg) {
    return { Authorization: `Bearer ${cfg.apiKey}`, "Content-Type": "application/json" };
  },
  async list(cfg, { search, openOnly = true, limit = 50 } = {}, fetchImpl) {
    const base = normalizeBaseUrl(cfg.baseUrl);
    const data = await safeFetchJson(`${base}/api/v1${withQuery("/tickets", { query: search, status: openOnly ? "Not Closed" : undefined })}`, {
      headers: this._headers(cfg), fetchImpl,
    });
    const rows = (Array.isArray(data?.tickets) ? data.tickets : []).slice(0, limit);
    return rows.map((t) => normalizeTicket({
      id: t.id, number: t.number ?? t.id, title: t.subject, status: t.status,
      priority: t.priority, customer: t.customer?.business_name ?? t.customer_business_then_name,
      contact: t.contact?.name, email: t.contact?.email, updatedAt: t.updated_at,
      url: `${base}/tickets/${t.id}`,
    }));
  },
  async get(cfg, id, fetchImpl) {
    const base = normalizeBaseUrl(cfg.baseUrl);
    const data = await safeFetchJson(`${base}/api/v1/tickets/${encodeURIComponent(id)}`, {
      headers: this._headers(cfg), fetchImpl,
    });
    const t = data?.ticket ?? data;
    return {
      ticket: normalizeTicket({
        id: t.id, number: t.number ?? t.id, title: t.subject, status: t.status,
        priority: t.priority, customer: t.customer?.business_name, contact: t.contact?.name,
        email: t.contact?.email, updatedAt: t.updated_at, url: `${base}/tickets/${t.id}`,
      }),
      description: str(t.comments?.[0]?.body),
      comments: (Array.isArray(t.comments) ? t.comments : []).map((c) => ({
        author: str(c.tech ?? c.subject), internal: Boolean(c.hidden), body: str(c.body), at: str(c.created_at),
      })),
    };
  },
  async reply(cfg, id, text, signature, fetchImpl) {
    const base = normalizeBaseUrl(cfg.baseUrl);
    return safeFetchJson(`${base}/api/v1/tickets/${encodeURIComponent(id)}/comment`, {
      method: "POST",
      headers: this._headers(cfg),
      body: JSON.stringify({ subject: "Reply", body: appendSig(text, signature), hidden: false, do_not_email: false }),
      fetchImpl,
    });
  },
  async note(cfg, id, text, fetchImpl) {
    const base = normalizeBaseUrl(cfg.baseUrl);
    return safeFetchJson(`${base}/api/v1/tickets/${encodeURIComponent(id)}/comment`, {
      method: "POST",
      headers: this._headers(cfg),
      body: JSON.stringify({ subject: "Internal note", body: text.trim(), hidden: true, do_not_email: true }),
      fetchImpl,
    });
  },
  async setStatus(cfg, id, status, fetchImpl) {
    const base = normalizeBaseUrl(cfg.baseUrl);
    return safeFetchJson(`${base}/api/v1/tickets/${encodeURIComponent(id)}`, {
      method: "PUT",
      headers: this._headers(cfg),
      body: JSON.stringify({ status }),
      fetchImpl,
    });
  },
};

const superops = {
  id: "superops",
  label: "SuperOps",
  docs: "https://developer.superops.com/",
  authHint: "Set TICKETS_BASE_URL (e.g. https://api.superops.ai/msp), TICKETS_API_KEY, TICKETS_INTEGRATION_CODE (CustomerSubDomain).",
  async _gql(cfg, query, variables, fetchImpl) {
    const base = normalizeBaseUrl(cfg.baseUrl);
    const data = await safeFetchJson(base, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${cfg.apiKey}`,
        CustomerSubDomain: cfg.integrationCode,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ query, variables }),
      fetchImpl,
    });
    if (Array.isArray(data?.errors) && data.errors.length) {
      throw new Error(data.errors[0].message || "SuperOps GraphQL error");
    }
    return data?.data;
  },
  async list(cfg, { openOnly = true, limit = 50 } = {}, fetchImpl) {
    const data = await this._gql(
      cfg,
      `query ($input: ListInfoInput!) { getTicketList(input: $input) { tickets { ticketId displayId subject status priority client { name } requester { name email } updatedTime } } }`,
      { input: { page: 1, pageSize: limit } },
      fetchImpl,
    );
    const rows = Array.isArray(data?.getTicketList?.tickets) ? data.getTicketList.tickets : [];
    return rows
      .filter((t) => !openOnly || statusIsOpen(t.status))
      .map((t) => normalizeTicket({
        id: t.ticketId, number: t.displayId ?? t.ticketId, title: t.subject, status: t.status,
        priority: t.priority, customer: t.client?.name, contact: t.requester?.name,
        email: t.requester?.email, updatedAt: t.updatedTime,
      }));
  },
  async get(cfg, id, fetchImpl) {
    const data = await this._gql(
      cfg,
      `query ($input: TicketIdentifierInput!) { getTicket(input: $input) { ticketId displayId subject description status priority client { name } requester { name email } updatedTime } }`,
      { input: { ticketId: id } },
      fetchImpl,
    );
    const t = data?.getTicket ?? {};
    return {
      ticket: normalizeTicket({
        id: t.ticketId, number: t.displayId ?? t.ticketId, title: t.subject, status: t.status,
        priority: t.priority, customer: t.client?.name, contact: t.requester?.name,
        email: t.requester?.email, updatedAt: t.updatedTime,
      }),
      description: str(t.description),
      comments: [],
    };
  },
  async reply(cfg, id, text, signature, fetchImpl) {
    return this._gql(
      cfg,
      `mutation ($input: TicketNoteInput!) { addTicketNote(input: $input) { noteId } }`,
      { input: { ticketId: id, content: appendSig(text, signature), privacyType: "PUBLIC" } },
      fetchImpl,
    );
  },
  async note(cfg, id, text, fetchImpl) {
    return this._gql(
      cfg,
      `mutation ($input: TicketNoteInput!) { addTicketNote(input: $input) { noteId } }`,
      { input: { ticketId: id, content: text.trim(), privacyType: "PRIVATE" } },
      fetchImpl,
    );
  },
  async setStatus(cfg, id, status, fetchImpl) {
    return this._gql(
      cfg,
      `mutation ($input: UpdateTicketInput!) { updateTicket(input: $input) { ticketId status } }`,
      { input: { ticketId: id, status } },
      fetchImpl,
    );
  },
};

const zendesk = {
  id: "zendesk",
  label: "Zendesk",
  docs: "https://developer.zendesk.com/api-reference/ticketing/tickets/tickets/",
  authHint: "Set TICKETS_BASE_URL (e.g. https://your-sub.zendesk.com), TICKETS_USERNAME (email), TICKETS_API_KEY (API token).",
  _headers(cfg) {
    return { Authorization: basicAuth(`${cfg.username}/token`, cfg.apiKey), "Content-Type": "application/json" };
  },
  async list(cfg, { search, openOnly = true, limit = 50 } = {}, fetchImpl) {
    const base = normalizeBaseUrl(cfg.baseUrl);
    if (search || openOnly) {
      const q = ["type:ticket", openOnly ? "-status:closed -status:solved" : "", search || ""].filter(Boolean).join(" ");
      const data = await safeFetchJson(`${base}/api/v2${withQuery("/search.json", { query: q, per_page: limit })}`, {
        headers: this._headers(cfg), fetchImpl,
      });
      return (Array.isArray(data?.results) ? data.results : []).map((t) => normalizeTicket({
        id: t.id, number: t.id, title: t.subject, status: t.status, priority: t.priority,
        updatedAt: t.updated_at, url: `${base}/agent/tickets/${t.id}`,
      }));
    }
    const data = await safeFetchJson(`${base}/api/v2${withQuery("/tickets.json", { per_page: limit })}`, {
      headers: this._headers(cfg), fetchImpl,
    });
    return (Array.isArray(data?.tickets) ? data.tickets : []).map((t) => normalizeTicket({
      id: t.id, number: t.id, title: t.subject, status: t.status, priority: t.priority,
      updatedAt: t.updated_at, url: `${base}/agent/tickets/${t.id}`,
    }));
  },
  async get(cfg, id, fetchImpl) {
    const base = normalizeBaseUrl(cfg.baseUrl);
    const data = await safeFetchJson(`${base}/api/v2/tickets/${encodeURIComponent(id)}.json`, {
      headers: this._headers(cfg), fetchImpl,
    });
    const cData = await safeFetchJson(`${base}/api/v2/tickets/${encodeURIComponent(id)}/comments.json`, {
      headers: this._headers(cfg), fetchImpl,
    }).catch(() => ({ comments: [] }));
    const t = data?.ticket ?? data;
    return {
      ticket: normalizeTicket({
        id: t.id, number: t.id, title: t.subject, status: t.status, priority: t.priority,
        updatedAt: t.updated_at, url: `${base}/agent/tickets/${t.id}`,
      }),
      description: str(t.description),
      comments: (Array.isArray(cData?.comments) ? cData.comments : []).map((c) => ({
        author: str(c.author_id), internal: !c.public, body: str(c.plain_body ?? c.body), at: str(c.created_at),
      })),
    };
  },
  async reply(cfg, id, text, signature, fetchImpl) {
    const base = normalizeBaseUrl(cfg.baseUrl);
    return safeFetchJson(`${base}/api/v2/tickets/${encodeURIComponent(id)}.json`, {
      method: "PUT",
      headers: this._headers(cfg),
      body: JSON.stringify({ ticket: { comment: { body: appendSig(text, signature), public: true } } }),
      fetchImpl,
    });
  },
  async note(cfg, id, text, fetchImpl) {
    const base = normalizeBaseUrl(cfg.baseUrl);
    return safeFetchJson(`${base}/api/v2/tickets/${encodeURIComponent(id)}.json`, {
      method: "PUT",
      headers: this._headers(cfg),
      body: JSON.stringify({ ticket: { comment: { body: text.trim(), public: false } } }),
      fetchImpl,
    });
  },
  async setStatus(cfg, id, status, fetchImpl) {
    const base = normalizeBaseUrl(cfg.baseUrl);
    return safeFetchJson(`${base}/api/v2/tickets/${encodeURIComponent(id)}.json`, {
      method: "PUT",
      headers: this._headers(cfg),
      body: JSON.stringify({ ticket: { status } }),
      fetchImpl,
    });
  },
};

const freshdesk = {
  id: "freshdesk",
  label: "Freshdesk",
  docs: "https://developers.freshdesk.com/api/",
  authHint: "Set TICKETS_BASE_URL (e.g. https://your-sub.freshdesk.com) and TICKETS_API_KEY.",
  _headers(cfg) {
    return { Authorization: basicAuth(cfg.apiKey, "X"), "Content-Type": "application/json" };
  },
  async list(cfg, { openOnly = true, limit = 50 } = {}, fetchImpl) {
    const base = normalizeBaseUrl(cfg.baseUrl);
    const data = await safeFetchJson(`${base}/api/v2${withQuery("/tickets", { per_page: Math.min(limit, 100) })}`, {
      headers: this._headers(cfg), fetchImpl,
    });
    return (Array.isArray(data) ? data : [])
      .filter((t) => !openOnly || (t.status !== 4 && t.status !== 5))
      .map((t) => normalizeTicket({
        id: t.id, number: t.id, title: t.subject, status: t.status, priority: t.priority,
        updatedAt: t.updated_at, url: `${base}/a/tickets/${t.id}`,
      }));
  },
  async get(cfg, id, fetchImpl) {
    const base = normalizeBaseUrl(cfg.baseUrl);
    const t = await safeFetchJson(`${base}/api/v2/tickets/${encodeURIComponent(id)}?include=conversations`, {
      headers: this._headers(cfg), fetchImpl,
    });
    return {
      ticket: normalizeTicket({
        id: t.id, number: t.id, title: t.subject, status: t.status, priority: t.priority,
        updatedAt: t.updated_at, url: `${base}/a/tickets/${t.id}`,
      }),
      description: str(t.description_text ?? t.description),
      comments: (Array.isArray(t.conversations) ? t.conversations : []).map((c) => ({
        author: str(c.from_email ?? c.user_id), internal: Boolean(c.private), body: str(c.body_text ?? c.body), at: str(c.created_at),
      })),
    };
  },
  async reply(cfg, id, text, signature, fetchImpl) {
    const base = normalizeBaseUrl(cfg.baseUrl);
    return safeFetchJson(`${base}/api/v2/tickets/${encodeURIComponent(id)}/reply`, {
      method: "POST",
      headers: this._headers(cfg),
      body: JSON.stringify({ body: appendSig(text, signature) }),
      fetchImpl,
    });
  },
  async note(cfg, id, text, fetchImpl) {
    const base = normalizeBaseUrl(cfg.baseUrl);
    return safeFetchJson(`${base}/api/v2/tickets/${encodeURIComponent(id)}/notes`, {
      method: "POST",
      headers: this._headers(cfg),
      body: JSON.stringify({ body: text.trim(), private: true }),
      fetchImpl,
    });
  },
  async setStatus(cfg, id, status, fetchImpl) {
    const base = normalizeBaseUrl(cfg.baseUrl);
    const code = Number(status);
    if (!Number.isFinite(code)) throw new Error("Freshdesk status update requires a numeric status (2=Open, 3=Pending, 4=Resolved, 5=Closed).");
    return safeFetchJson(`${base}/api/v2/tickets/${encodeURIComponent(id)}`, {
      method: "PUT",
      headers: this._headers(cfg),
      body: JSON.stringify({ status: code }),
      fetchImpl,
    });
  },
};

const jira = {
  id: "jira",
  label: "Jira Service Management",
  docs: "https://developer.atlassian.com/cloud/jira/service-desk/rest/",
  authHint: "Set TICKETS_BASE_URL (e.g. https://your-org.atlassian.net), TICKETS_USERNAME (email), TICKETS_API_KEY (API token).",
  _headers(cfg) {
    return { Authorization: basicAuth(cfg.username, cfg.apiKey), "Content-Type": "application/json" };
  },
  async list(cfg, { search, openOnly = true, limit = 50 } = {}, fetchImpl) {
    const base = normalizeBaseUrl(cfg.baseUrl);
    const clauses = [];
    if (openOnly) clauses.push("statusCategory != Done");
    if (search) clauses.push(`text ~ "${search.replace(/"/g, "")}"`);
    const jql = `${clauses.join(" AND ") || "ORDER BY updated DESC"}${clauses.length ? " ORDER BY updated DESC" : ""}`;
    const data = await safeFetchJson(`${base}/rest/api/3/search/jql`, {
      method: "POST",
      headers: this._headers(cfg),
      body: JSON.stringify({ jql, maxResults: limit, fields: ["summary", "status", "priority", "reporter", "updated"] }),
      fetchImpl,
    });
    return (Array.isArray(data?.issues) ? data.issues : []).map((i) => normalizeTicket({
      id: i.key, number: i.key, title: i.fields?.summary, status: i.fields?.status?.name,
      priority: i.fields?.priority?.name, contact: i.fields?.reporter?.displayName,
      email: i.fields?.reporter?.emailAddress, updatedAt: i.fields?.updated, url: `${base}/browse/${i.key}`,
    }));
  },
  async get(cfg, id, fetchImpl) {
    const base = normalizeBaseUrl(cfg.baseUrl);
    const i = await safeFetchJson(`${base}/rest/api/3/issue/${encodeURIComponent(id)}`, {
      headers: this._headers(cfg), fetchImpl,
    });
    const cData = await safeFetchJson(`${base}/rest/api/3/issue/${encodeURIComponent(id)}/comment`, {
      headers: this._headers(cfg), fetchImpl,
    }).catch(() => ({ comments: [] }));
    const extractText = (node) => {
      if (!node) return "";
      if (typeof node === "string") return node;
      if (node.text) return node.text;
      return Array.isArray(node.content) ? node.content.map(extractText).join(" ") : "";
    };
    return {
      ticket: normalizeTicket({
        id: i.key, number: i.key, title: i.fields?.summary, status: i.fields?.status?.name,
        priority: i.fields?.priority?.name, contact: i.fields?.reporter?.displayName,
        email: i.fields?.reporter?.emailAddress, updatedAt: i.fields?.updated, url: `${base}/browse/${i.key}`,
      }),
      description: extractText(i.fields?.description),
      comments: (Array.isArray(cData?.comments) ? cData.comments : []).map((c) => ({
        author: str(c.author?.displayName), internal: false, body: extractText(c.body), at: str(c.created),
      })),
    };
  },
  async _postComment(cfg, id, text, fetchImpl) {
    const base = normalizeBaseUrl(cfg.baseUrl);
    return safeFetchJson(`${base}/rest/api/3/issue/${encodeURIComponent(id)}/comment`, {
      method: "POST",
      headers: this._headers(cfg),
      body: JSON.stringify({
        body: { type: "doc", version: 1, content: [{ type: "paragraph", content: [{ type: "text", text }] }] },
      }),
      fetchImpl,
    });
  },
  async reply(cfg, id, text, signature, fetchImpl) {
    return this._postComment(cfg, id, appendSig(text, signature), fetchImpl);
  },
  async note(cfg, id, text, fetchImpl) {
    return this._postComment(cfg, id, `[Internal] ${text.trim()}`, fetchImpl);
  },
  async setStatus(cfg, id, status, fetchImpl) {
    const base = normalizeBaseUrl(cfg.baseUrl);
    return safeFetchJson(`${base}/rest/api/3/issue/${encodeURIComponent(id)}/transitions`, {
      method: "POST",
      headers: this._headers(cfg),
      body: JSON.stringify({ transition: { id: String(status) } }),
      fetchImpl,
    });
  },
};

const custom = {
  id: "custom",
  label: "Custom REST API",
  docs: "Configure any HTTPS ticket API using TICKETS_BASE_URL, TICKETS_API_KEY, TICKETS_AUTH_HEADER, and custom paths.",
  authHint: "Set TICKETS_BASE_URL, TICKETS_API_KEY, optional TICKETS_AUTH_HEADER (default Authorization), TICKETS_CUSTOM_LIST_PATH (/tickets), TICKETS_CUSTOM_REPLY_PATH (/tickets/{id}/reply).",
  _safePath(p, fallback) {
    const val = (p || fallback).trim();
    if (!val.startsWith("/") || val.startsWith("//") || val.includes("..")) {
      throw new Error(`Unsafe custom ticket path "${val}". Use a single-leading-slash relative path.`);
    }
    return val;
  },
  _headers(cfg) {
    const h = { "Content-Type": "application/json" };
    if (cfg.apiKey) h[cfg.authHeader || "Authorization"] = cfg.authHeader && cfg.authHeader.toLowerCase() !== "authorization" ? cfg.apiKey : (cfg.apiKey.includes(" ") ? cfg.apiKey : `Bearer ${cfg.apiKey}`);
    return h;
  },
  async list(cfg, { search, openOnly = true, limit = 50 } = {}, fetchImpl) {
    const base = normalizeBaseUrl(cfg.baseUrl);
    const listPath = this._safePath(cfg.customListPath, "/tickets");
    const data = await safeFetchJson(`${base}${withQuery(listPath, { search, open: openOnly ? "true" : undefined, limit })}`, {
      headers: this._headers(cfg), fetchImpl,
    });
    const rows = Array.isArray(data?.tickets) ? data.tickets : Array.isArray(data?.items) ? data.items : Array.isArray(data) ? data : [];
    return rows.map((t) => normalizeTicket({
      id: t.id ?? t.ticketId, number: t.number ?? t.ticketNumber ?? t.id, title: t.title ?? t.subject ?? t.summary,
      status: t.status, priority: t.priority, customer: t.customer ?? t.client ?? t.organization,
      contact: t.contact ?? t.requester, email: t.email, updatedAt: t.updatedAt ?? t.updated_at, url: t.url,
    }));
  },
  async get(cfg, id, fetchImpl) {
    const base = normalizeBaseUrl(cfg.baseUrl);
    const listPath = this._safePath(cfg.customListPath, "/tickets").replace(/\/+$/, "");
    const t = await safeFetchJson(`${base}${listPath}/${encodeURIComponent(id)}`, {
      headers: this._headers(cfg), fetchImpl,
    });
    return {
      ticket: normalizeTicket({
        id: t.id ?? id, number: t.number ?? t.ticketNumber ?? id, title: t.title ?? t.subject ?? t.summary,
        status: t.status, priority: t.priority, customer: t.customer ?? t.client,
        contact: t.contact ?? t.requester, email: t.email, updatedAt: t.updatedAt ?? t.updated_at, url: t.url,
      }),
      description: str(t.description ?? t.body),
      comments: Array.isArray(t.comments) ? t.comments.map((c) => ({
        author: str(c.author ?? c.from), internal: Boolean(c.internal ?? c.private), body: str(c.body ?? c.text), at: str(c.at ?? c.created_at),
      })) : [],
    };
  },
  async reply(cfg, id, text, signature, fetchImpl) {
    const base = normalizeBaseUrl(cfg.baseUrl);
    const path = this._safePath(cfg.customReplyPath, "/tickets/{id}/reply").replace("{id}", encodeURIComponent(id));
    return safeFetchJson(`${base}${path}`, {
      method: "POST",
      headers: this._headers(cfg),
      body: JSON.stringify({ body: appendSig(text, signature), public: true }),
      fetchImpl,
    });
  },
  async note(cfg, id, text, fetchImpl) {
    const base = normalizeBaseUrl(cfg.baseUrl);
    const path = this._safePath(cfg.customReplyPath, "/tickets/{id}/reply").replace("{id}", encodeURIComponent(id));
    return safeFetchJson(`${base}${path}`, {
      method: "POST",
      headers: this._headers(cfg),
      body: JSON.stringify({ body: text.trim(), public: false, internal: true }),
      fetchImpl,
    });
  },
  async setStatus(cfg, id, status, fetchImpl) {
    const base = normalizeBaseUrl(cfg.baseUrl);
    const listPath = this._safePath(cfg.customListPath, "/tickets").replace(/\/+$/, "");
    return safeFetchJson(`${base}${listPath}/${encodeURIComponent(id)}`, {
      method: "PATCH",
      headers: this._headers(cfg),
      body: JSON.stringify({ status }),
      fetchImpl,
    });
  },
};

export const PROVIDERS = {
  halopsa,
  autotask,
  connectwise,
  syncro,
  superops,
  zendesk,
  freshdesk,
  jira,
  custom,
};

export function loadTicketsConfig(env = process.env) {
  return {
    provider: (env.TICKETS_PROVIDER ?? "").trim().toLowerCase(),
    baseUrl: (env.TICKETS_BASE_URL ?? "").trim(),
    apiKey: (env.TICKETS_API_KEY ?? "").trim(),
    username: (env.TICKETS_USERNAME ?? "").trim(),
    integrationCode: (env.TICKETS_INTEGRATION_CODE ?? "").trim(),
    authHeader: (env.TICKETS_AUTH_HEADER ?? "").trim(),
    customListPath: (env.TICKETS_CUSTOM_LIST_PATH ?? "").trim(),
    customReplyPath: (env.TICKETS_CUSTOM_REPLY_PATH ?? "").trim(),
  };
}

export function getActiveProvider(cfg) {
  const id = cfg.provider;
  if (!id) throw new Error(`Set TICKETS_PROVIDER in Settings → Add-ons → Tickets. Supported: ${Object.keys(PROVIDERS).join(", ")}`);
  const provider = PROVIDERS[id];
  if (!provider) throw new Error(`Unknown TICKETS_PROVIDER "${id}". Supported: ${Object.keys(PROVIDERS).join(", ")}`);
  if (!cfg.baseUrl) throw new Error(`Set TICKETS_BASE_URL for provider "${id}". ${provider.authHint}`);
  return provider;
}
