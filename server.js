const express = require('express');
const { createCin7Usage } = require('./cin7-usage');
const {makeStatement}=require('./invoice-statement');
const fetch = require('node-fetch');
const cors = require('cors');
const {AALS_BRANCH,evaluateInventory,unavailable,inventoryNotes,needsInitialInventory,isCatalog,initialStatus,canRecheck}=require('./inventory-rules');
const SUPABASE_SERVICE_ROLE_KEY=process.env.SUPABASE_SERVICE_ROLE_KEY || '';

const app = express();

// Shared team emails use existing server-only configuration; no Cin7 calls.
app.get('/api/team-notifications/health', (req,res)=>res.json({ok:true,version:1}));
import('./team-notification-runner.mjs').then(({installTeamNotificationWorker})=>{
  installTeamNotificationWorker({fetcher:fetch,env:name=>process.env[name]});
}).catch(()=>console.error('Team notification module could not start'));

const PORT = process.env.PORT || 3000;

function tomorrowIsoDateV21(){
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0,10);
}


const CIN7_USERNAME = process.env.CIN7_PLATFORMS_USERNAME;
const CIN7_API_KEY = process.env.CIN7_PLATFORMS_API_KEY;
const CIN7_BASE_URL = (process.env.CIN7_BASE_URL || 'https://api.cin7.com/api/v1').replace(/\/$/, '');
const CIN7_REQUEST_TIMEOUT_MS = 12_000;
const CIN7_MAX_ATTEMPTS = 3;
let cin7BlockedUntil = 0;

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY;
const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || 'l.gonzalez@allamericanlightingsolutions.com').toLowerCase();


// --- v12 Cin7 tracking/status extraction helpers ---
function firstValueV12(obj, keys){
  for(const k of keys){
    if(obj && obj[k] !== undefined && obj[k] !== null && String(obj[k]).trim() !== '') return obj[k];
  }
  return null;
}
function deepFindValueV12(obj, keyRegex, maxDepth=4){
  const seen=new Set();
  function walk(x,depth){
    if(!x || depth>maxDepth || seen.has(x))return null;
    if(typeof x==='object')seen.add(x);
    if(Array.isArray(x)){
      for(const item of x){
        const v=walk(item,depth+1);
        if(v!==null && v!==undefined && String(v).trim()!=='')return v;
      }
      return null;
    }
    if(typeof x==='object'){
      for(const [k,v] of Object.entries(x)){
        if(keyRegex.test(k) && v!==null && v!==undefined && String(v).trim()!=='')return v;
      }
      for(const v of Object.values(x)){
        const found=walk(v,depth+1);
        if(found!==null && found!==undefined && String(found).trim()!=='')return found;
      }
    }
    return null;
  }
  return walk(obj,0);
}
function cin7TrackingInfoV12(order){
  const tracking = firstValueV12(order, [
    'tracking','trackingNumber','tracking_number','TrackingNumber','TrackingNo','trackingNo',
    'consignmentNumber','ConsignmentNumber','shipmentTracking','ShipmentTracking'
  ]) || deepFindValueV12(order, /(tracking|consignment).*?(number|no)?$/i);

  const carrier = firstValueV12(order, [
    'carrier','Carrier','shippingCarrier','ShippingCarrier','shipCarrier','ShipCarrier',
    'deliveryCompany','DeliveryCompany','freightProvider','FreightProvider'
  ]) || deepFindValueV12(order, /(carrier|deliveryCompany|freightProvider|shippingProvider)/i);

  const eta = firstValueV12(order, [
    'eta','ETA','estimatedDelivery','EstimatedDelivery','deliveryDate','DeliveryDate',
    'requiredBy','RequiredBy'
  ]) || deepFindValueV12(order, /(eta|estimatedDelivery|deliveryDate|requiredBy)/i);

  const etd = firstValueV12(order, [
    'etd','ETD','dispatchDate','DispatchDate','shippedDate','ShippedDate',
    'shipDate','ShipDate'
  ]) || deepFindValueV12(order, /(etd|dispatchDate|shippedDate|shipDate)/i);

  const status = firstValueV12(order, ['status','Status','stage','Stage','orderStatus','OrderStatus']);
  const shipMethod = firstValueV12(order, ['shipMethod','ShipMethod','shippingMethod','ShippingMethod','deliveryMethod','DeliveryMethod']);

  return {
    tracking: tracking ? String(tracking).trim() : null,
    carrier: carrier ? String(carrier).trim() : (shipMethod ? String(shipMethod).trim() : null),
    eta: eta || null,
    etd: etd || null,
    cin7_status: status ? String(status).trim() : null,
    ship_method: shipMethod ? String(shipMethod).trim() : null
  };
}
function mapCin7StatusV12(status, tracking){
  const s=String(status||'').toLowerCase();
  if(/cancel/.test(s))return 'cancelled';
  if(/deliver|complete|fulfilled|closed/.test(s))return 'delivered';
  if(/dispatch|shipp|transit|picked/.test(s) || tracking)return 'shipped';
  if(/approved|authorized|release|pick|pack|process/.test(s))return 'processing';
  if(/quote|approval|pending/.test(s))return 'pending_approval';
  if(/new|draft/.test(s))return 'created';
  return null;
}


app.use(cors());
app.use(express.json({ limit: '10mb' }));

const cin7Usage = createCin7Usage({
  enabled: process.env.CIN7_USAGE_ENABLED === 'true',
  databaseUrl: SUPABASE_URL,
  serviceKey: SUPABASE_SERVICE_ROLE_KEY,
  alertRecipients: process.env.CIN7_USAGE_ALERT_RECIPIENTS,
  alertAt: Number(process.env.CIN7_USAGE_ALERT_AT || 4000),
  fetch,
  sendEmail: (message) => sendResendEmailV18({fromEmail:process.env.FROM_EMAIL || "onboarding@resend.dev", ...message}),
});
app.use(cin7Usage.middleware);

app.get('/api/admin/cin7-usage', async (req, res) => {
  try {
    await verifyAdmin(req);
  } catch {
    return res.status(403).json({success:false,error:'Administrator access is required.'});
  }
  if (!cin7Usage.active) {
    return res.status(503).json({success:false,error:'Cin7 usage tracking is disabled.'});
  }
  try {
    res.set('Cache-Control', 'no-store').json({success:true,usage:await cin7Usage.summary()});
  } catch {
    res.status(503).json({success:false,error:'Cin7 usage data is temporarily unavailable.'});
  }
});

function authHeader() {
  const creds = Buffer.from(`${CIN7_USERNAME}:${CIN7_API_KEY}`).toString('base64');
  return `Basic ${creds}`;
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function cin7RateLimitError() {
  const retryAfterSeconds = Math.max(1, Math.ceil((cin7BlockedUntil - Date.now()) / 1000));
  const retryAt = new Date(cin7BlockedUntil).toISOString();
  return Object.assign(new Error(`Cin7 API error 429: rate limit reached. Retry after ${retryAt}.`), { retryAfterSeconds });
}

function sendCin7SyncError(res, error) {
  if (error.retryAfterSeconds) {
    res.set('Retry-After', String(error.retryAfterSeconds));
    res.set('Access-Control-Expose-Headers', 'Retry-After');
    return res.status(429).json({ success: false, error: error.message });
  }
  return res.status(500).json({ success: false, error: error.message });
}

async function cin7Fetch(url, options = {}) {
  const controller = new AbortController();
  const deadline = Date.now() + CIN7_REQUEST_TIMEOUT_MS;
  const timeout = setTimeout(() => controller.abort(), CIN7_REQUEST_TIMEOUT_MS);
  const endpoint = url.slice(CIN7_BASE_URL.length + 1).split(/[/?]/, 1)[0];
  let attempt = 0;

  try {
    for (attempt = 1; attempt <= CIN7_MAX_ATTEMPTS; attempt++) {
      if (Date.now() < cin7BlockedUntil) throw cin7RateLimitError();
      const res = await cin7Usage.attempt(() => fetch(url, {
        ...options,
        signal: controller.signal,
        headers: {
          'Authorization': authHeader(),
          'Content-Type': 'application/json',
          ...(options.headers || {})
        }
      }), endpoint, options.method, attempt);

      if (res.status === 429) {
        const retryAfter = res.headers.get('retry-after');
        const retryAfterMs = /^\d+$/.test(retryAfter || '')
          ? Number(retryAfter) * 1000
          : Date.parse(retryAfter) - Date.now();
        const backoffMs = 1000 * 2 ** (attempt - 1);
        const waitMs = Number.isFinite(retryAfterMs) ? Math.max(backoffMs, retryAfterMs) : backoffMs;
        const now = Date.now();
        cin7BlockedUntil = Math.max(cin7BlockedUntil, now + waitMs);
        const pauseMs = cin7BlockedUntil - now;
        const willRetry = attempt < CIN7_MAX_ATTEMPTS && cin7BlockedUntil < deadline;
        console.warn('Cin7 upstream response', { endpoint, status: res.status, attempt, willRetry, retryAfterMs: Number.isFinite(retryAfterMs) ? retryAfterMs : null });
        res.body.destroy();
        if (!willRetry) throw cin7RateLimitError();
        await sleep(pauseMs);
        continue;
      }

      if (!res.ok) console.warn('Cin7 upstream response', { endpoint, status: res.status, attempt });
      const text = await res.text();
      let data;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        data = text;
      }

      if (!res.ok) {
        throw new Error(`Cin7 API error ${res.status}: ${typeof data === 'string' ? data : JSON.stringify(data)}`);
      }
      return data;
    }
  } catch (error) {
    if (!controller.signal.aborted) throw error;
    console.warn('Cin7 upstream timeout', { endpoint, attempt, timeoutMs: CIN7_REQUEST_TIMEOUT_MS });
    throw new Error(`Cin7 API request timed out after ${CIN7_REQUEST_TIMEOUT_MS / 1000} seconds. Try again later.`);
  } finally {
    clearTimeout(timeout);
  }
}

async function fetchAllPages(endpoint, extraParams = '') {
  let page = 1;
  const limit = 250;
  let allResults = [];
  const seenStockPagesV37=new Set();

  while (true) {
    const url = `${CIN7_BASE_URL}/${endpoint}?rows=${limit}&page=${page}${extraParams}`;
    const data = await cin7Fetch(url);
    await sleep(350);

    const items = Array.isArray(data)
      ? data
      : data.ProductList || data.Products || data.BranchList || data.Branches || data.StockList || data.Stock || [];

    if (!items || items.length === 0) break;
    if(String(endpoint).toLowerCase()==='stock'){const fingerprint=JSON.stringify(items);if(seenStockPagesV37.has(fingerprint))throw new Error('Cin7 repeated a stock page; manual inventory review is required.');seenStockPagesV37.add(fingerprint);}
    allResults = allResults.concat(items);
    if (items.length < limit && String(endpoint).toLowerCase()!=='stock') break;
    page++;
  }

  return allResults;
}

async function fetchAllPagesSafe(endpoint, extraParams = '') {
  let page = 1;
  const limit = 250;
  let allResults = [];
  const seenStockPagesV37=new Set();

  while (true) {
    const joiner = extraParams ? '&' : '';
    const url = `${CIN7_BASE_URL}/${endpoint}?rows=${limit}&page=${page}${joiner}${extraParams}`;
    const data = await cin7Fetch(url);
    await sleep(350);

    const items = Array.isArray(data)
      ? data
      : data.ProductList || data.Products || data.BranchList || data.Branches || data.StockList || data.Stock || [];

    if (!items || items.length === 0) break;
    if(String(endpoint).toLowerCase()==='stock'){const fingerprint=JSON.stringify(items);if(seenStockPagesV37.has(fingerprint))throw new Error('Cin7 repeated a stock page; manual inventory review is required.');seenStockPagesV37.add(fingerprint);}
    allResults = allResults.concat(items);
    if (items.length < limit && String(endpoint).toLowerCase()!=='stock') break;
    page++;
  }

  return allResults;
}

function pickFirst(obj, keys) {
  for (const key of keys) {
    if (obj && obj[key] !== undefined && obj[key] !== null && String(obj[key]).trim() !== '') {
      return obj[key];
    }
  }
  return '';
}

function stripHtml(value) {
  return String(value || '')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeImageList(p) {
  const result = [];
  const direct = pickFirst(p, [
    'PictureURL','PictureUrl','ImageURL','ImageUrl','Image','Photo','PhotoURL','ProductImage','ThumbnailURL'
  ]);
  if (direct) result.push(String(direct));

  for (const key of ['images','Images','productImages','ProductImages']) {
    const arr = Array.isArray(p[key]) ? p[key] : [];
    arr.forEach(img => {
      if (typeof img === 'string') result.push(img);
      else {
        const link = img.link || img.url || img.URL || img.ImageURL || img.PictureURL;
        if (link) result.push(String(link));
      }
    });
  }
  return [...new Set(result.filter(Boolean))];
}


function normalizeProductOptions(p) {
  const options = Array.isArray(p.productOptions) ? p.productOptions
    : Array.isArray(p.ProductOptions) ? p.ProductOptions
    : [];

  return options.map(opt => ({
    id: pickFirst(opt, ['id','ID','Id','productOptionId','ProductOptionId']),
    code: pickFirst(opt, ['code','Code','productOptionCode','ProductOptionCode','sku','SKU']),
    barcode: pickFirst(opt, ['barcode','Barcode','productOptionBarcode','ProductOptionBarcode']),
    supplierCode: pickFirst(opt, ['supplierCode','SupplierCode']),
    option1: pickFirst(opt, ['option1','Option1']),
    option2: pickFirst(opt, ['option2','Option2']),
    option3: pickFirst(opt, ['option3','Option3']),
    size: pickFirst(opt, ['size','Size']),
    weight: pickFirst(opt, ['weight','Weight']),
    retailPrice: pickFirst(opt, ['retailPrice','RetailPrice']),
    wholesalePrice: pickFirst(opt, ['wholesalePrice','WholesalePrice']),
    vipPrice: pickFirst(opt, ['vipPrice','VipPrice']),
    specialPrice: pickFirst(opt, ['specialPrice','SpecialPrice']),
    stockAvailable: pickFirst(opt, ['stockAvailable','StockAvailable']),
    stockOnHand: pickFirst(opt, ['stockOnHand','StockOnHand'])
  })).filter(opt => opt.code || opt.barcode || opt.supplierCode);
}

function getPrimaryProductCode(p, options) {
  return pickFirst(p, ['code','SKU','Sku','Code','ProductCode'])
    || pickFirst(options[0] || {}, ['code','barcode','supplierCode'])
    || pickFirst(p, ['styleCode','StyleCode']);
}


function normalizeCin7Product(p) {
  const descriptionHtml = pickFirst(p, [
    'description','Description','ShortDescription','LongDescription','ProductDescription','WebDescription','Notes'
  ]);

  const pdfDescriptionHtml = pickFirst(p, [
    'pdfDescription','PdfDescription','specification','Specification','Specifications','specifications'
  ]);

  const images = normalizeImageList(p);
  const image = images[0] || '';
  const productOptions = normalizeProductOptions(p);
  const primaryCode = getPrimaryProductCode(p, productOptions);

  const specs = {
    brand: pickFirst(p, ['brand','Brand']),
    category: pickFirst(p, ['category','Category']),
    subCategory: pickFirst(p, ['subCategory','SubCategory']),
    barcode: pickFirst(p, ['barcode','Barcode','BarcodeNumber']),
    uom: pickFirst(p, ['uom','UOM','UnitOfMeasure']),
    status: pickFirst(p, ['status','Status']),
    tags: pickFirst(p, ['tags','Tags']),
    supplierCode: pickFirst(p, ['supplierCode','SupplierCode']),
    styleCode: pickFirst(p, ['styleCode','StyleCode']),
    productType: pickFirst(p, ['productType','ProductType']),
    productSubtype: pickFirst(p, ['productSubtype','ProductSubtype']),
    size: pickFirst(p, ['size','Size']),
    weight: pickFirst(p, ['weight','Weight','UnitWeight']),
    length: pickFirst(p, ['length','Length']),
    width: pickFirst(p, ['width','Width']),
    height: pickFirst(p, ['height','Height']),
    volume: pickFirst(p, ['volume','Volume']),
    option1: pickFirst(p, ['option1','Option1']),
    option2: pickFirst(p, ['option2','Option2']),
    option3: pickFirst(p, ['option3','Option3']),
    optionLabel1: pickFirst(p, ['optionLabel1','OptionLabel1']),
    optionLabel2: pickFirst(p, ['optionLabel2','OptionLabel2']),
    optionLabel3: pickFirst(p, ['optionLabel3','OptionLabel3']),
    pdfUpload: pickFirst(p, ['pdfUpload','PdfUpload','specSheet','SpecSheet']),
    customFields: p.customFields || p.CustomFields || {}
  };

  return {
    id: pickFirst(p, ['id','ID','Id','productID','ProductID']),
    sku: primaryCode,
    code: primaryCode,
    name: pickFirst(p, ['name','Name','ProductName']),
    category: specs.category,
    brand: specs.brand,
    price: pickFirst(p, ['retailPrice','PriceTier1','Price','RetailPrice']) || 0,
    wholesalePrice: pickFirst(p, ['wholesalePrice','WholesalePrice']) || 0,
    costPrice: pickFirst(p, ['unitCost','UnitCost','CostPrice','Cost']) || 0,
    description: stripHtml(descriptionHtml),
    descriptionHtml,
    pdfDescription: stripHtml(pdfDescriptionHtml),
    pdfDescriptionHtml,
    barcode: specs.barcode,
    unit: specs.uom,
    status: specs.status,
    tags: specs.tags,
    image,
    images,
    specs,
    productOptions,
    optionCodes: productOptions.map(opt => opt.code).filter(Boolean),
    raw: p
  };
}


async function verifyAdmin(req, { staticOnly = false } = {}) {
  const authHeader = req.headers.authorization || '';
  const token = authHeader.replace(/^Bearer\s+/i, '').trim();

  if (!token) {
    throw new Error('Missing Authorization token.');
  }

  if (!SUPABASE_URL || !SUPABASE_ANON_KEY) {
    throw new Error('Missing Supabase environment variables.');
  }

  const userRes = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
    headers: {
      apikey: SUPABASE_ANON_KEY,
      Authorization: `Bearer ${token}`
    }
  });

  const user = await userRes.json().catch(() => null);

  if (!userRes.ok || !user?.email) {
    const authCode = String(user?.error_code || user?.code || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80);
    let reason = 'Supabase rejected the portal session.';
    if (authCode === 'session_not_found' || authCode === 'refresh_token_not_found' || authCode === 'bad_jwt' || authCode === 'jwt_expired') {
      reason = 'The portal session is invalid or expired. Sign out and sign in again.';
    }
    if (userRes.status === 401 && /invalid api key/i.test(String(user?.message || user?.msg || ''))) {
      reason = 'The server Supabase API key is invalid. Check SUPABASE_ANON_KEY in Render.';
    }
    throw new Error('Could not verify Supabase user. ' + reason + ' [Supabase HTTP ' + userRes.status + (authCode ? ', code ' + authCode : '') + ']');
  }

  const email = String(user.email || '').toLowerCase();

  const staticAdmins = String(process.env.ADMIN_EMAILS || process.env.ADMIN_EMAIL || '')
    .split(',')
    .map(e => e.trim().toLowerCase())
    .filter(Boolean);

  const fallbackAdmins = [
    'l.gonzalez@allamericanlightingsolutions.com',
    'l.gonzalez@aalsusa.com',
    'e.suarez@allamericanlightingsolutions.com'
  ];

  if ([...staticAdmins, ...fallbackAdmins].includes(email)) {
    return { ...user, email };
  }

  if (staticOnly) throw new Error('A configured administrator is required.');

  // Shared Supabase admin table fallback
  try {
    const adminCheckUrl = `${SUPABASE_URL.replace(/\/$/, '')}/rest/v1/aals_admin_users?select=email,is_active&email=eq.${encodeURIComponent(email)}&is_active=eq.true`;
    const adminRes = await fetch(adminCheckUrl, {
      headers: {
        apikey: SUPABASE_ANON_KEY,
        Authorization: `Bearer ${token}`
      }
    });
    const adminRows = await adminRes.json().catch(() => []);
    if (adminRes.ok && Array.isArray(adminRows) && adminRows.length) {
      return { ...user, email };
    }
  } catch (err) {
    console.warn('Shared admin table check failed:', err.message);
  }

  throw new Error(`Only AALS admins can send orders to Cin7. Current user: ${email}`);
}

async function verifySignedInUserV41(req) {
  const authHeader = req.headers.authorization || '';
  const token = authHeader.replace(/^Bearer\s+/i, '').trim();
  if (!token) throw new Error('Missing Authorization token.');
  if (!SUPABASE_URL || !SUPABASE_ANON_KEY) throw new Error('Missing Supabase environment variables.');
  const userRes = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
    headers: { apikey: SUPABASE_ANON_KEY, Authorization: `Bearer ${token}` }
  });
  const user = await userRes.json().catch(() => null);
  if (!userRes.ok || !user?.email) throw new Error('Could not verify Supabase user.');
  return { ...user, email: String(user.email).trim().toLowerCase() };
}


function cleanText(value, max = 250) {
  return String(value || '').replace(/\s+/g, ' ').trim().slice(0, max);
}


// ─── v19 Gmail SMTP email sender, no external dependency required ─────────────

const tls = require('tls');
const crypto = require('crypto');

function smtpReadLineV19(socket, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    let timer = null;
    function cleanup() {
      clearTimeout(timer);
      socket.off('data', onData);
      socket.off('error', onError);
    }
    function onError(err) {
      cleanup();
      reject(err);
    }
    function onData(chunk) {
      const text = chunk.toString('utf8');
      // SMTP multiline responses use "250-" for continuation and "250 " for final.
      const lines = text.split(/\r?\n/).filter(Boolean);
      const last = lines[lines.length - 1] || text;
      if (/^\d{3}\s/.test(last) || lines.length === 1) {
        cleanup();
        resolve(text);
      }
    }
    timer = setTimeout(() => {
      cleanup();
      reject(new Error('SMTP timeout waiting for server response.'));
    }, timeoutMs);
    socket.on('data', onData);
    socket.on('error', onError);
  });
}

async function smtpCommandV19(socket, command, expectedCodes = []) {
  if (command) socket.write(command + '\r\n');
  const response = await smtpReadLineV19(socket);
  const code = Number(String(response).slice(0, 3));
  if (expectedCodes.length && !expectedCodes.includes(code)) {
    throw new Error(`SMTP command failed (${command || 'read'}): ${response}`);
  }
  return response;
}

function smtpEscapeAddressV19(email) {
  return String(email || '').replace(/[<>\r\n]/g, '').trim();
}

function buildMimeEmailV19({ fromEmail, to, subject, html }) {
  const boundary = 'aals_' + crypto.randomBytes(12).toString('hex');
  const toList = (to || []).map(smtpEscapeAddressV19).filter(Boolean).join(', ');
  return [
    `From: AALS Catalog <${smtpEscapeAddressV19(fromEmail)}>`,
    `To: ${toList}`,
    `Subject: ${String(subject || '').replace(/\r?\n/g, ' ')}`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/html; charset=UTF-8',
    'Content-Transfer-Encoding: 7bit',
    '',
    String(html || ''),
    '',
    `--${boundary}--`,
    '.',
    ''
  ].join('\r\n');
}

async function sendGmailSmtpEmailV19({ fromEmail, to, subject, html }) {
  const SMTP_USER = process.env.SMTP_USER || process.env.GMAIL_USER || '';
  const SMTP_PASS = process.env.SMTP_PASS || process.env.GMAIL_APP_PASSWORD || '';

  if (!SMTP_USER || !SMTP_PASS) {
    throw new Error('SMTP_USER and SMTP_PASS are not configured.');
  }

  const host = process.env.SMTP_HOST || 'smtp.gmail.com';
  const port = Number(process.env.SMTP_PORT || 465);
  const sender = fromEmail || process.env.FROM_EMAIL || SMTP_USER;
  const recipients = (to || []).map(smtpEscapeAddressV19).filter(Boolean);

  if (!recipients.length) throw new Error('No email recipients provided.');

  return await new Promise((resolve, reject) => {
    const socket = tls.connect(port, host, { servername: host }, async () => {
      try {
        await smtpReadLineV19(socket);
        await smtpCommandV19(socket, 'EHLO aals-catalog.local', [250]);
        await smtpCommandV19(socket, 'AUTH LOGIN', [334]);
        await smtpCommandV19(socket, Buffer.from(SMTP_USER).toString('base64'), [334]);
        await smtpCommandV19(socket, Buffer.from(SMTP_PASS).toString('base64'), [235]);
        await smtpCommandV19(socket, `MAIL FROM:<${smtpEscapeAddressV19(sender)}>`, [250]);
        for (const recipient of recipients) {
          await smtpCommandV19(socket, `RCPT TO:<${recipient}>`, [250, 251]);
        }
        await smtpCommandV19(socket, 'DATA', [354]);
        socket.write(buildMimeEmailV19({ fromEmail: sender, to: recipients, subject, html }));
        const dataResponse = await smtpReadLineV19(socket);
        const dataCode = Number(String(dataResponse).slice(0, 3));
        if (![250].includes(dataCode)) {
          throw new Error(`SMTP DATA failed: ${dataResponse}`);
        }
        await smtpCommandV19(socket, 'QUIT', [221]);
        socket.end();
        resolve({ id: 'gmail-smtp-' + Date.now(), provider: 'gmail_smtp' });
      } catch (err) {
        try { socket.end(); } catch (_) {}
        reject(err);
      }
    });

    socket.setTimeout(30000, () => {
      try { socket.destroy(); } catch (_) {}
      reject(new Error('SMTP connection timeout.'));
    });

    socket.on('error', reject);
  });
}


function getFirstItem(order) {
  return Array.isArray(order.items) && order.items.length ? order.items[0] : {};
}

function isValidEmail(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(value || '').trim());
}

const tapestryRouting = require('./tapestry-routing');
const catalogTeamPricing = require('./catalog-team-pricing');
function buildCin7SalesOrder(order, adminUser) {
  if(tapestryRouting.isTapestry(order))return tapestryRouting.build(order,adminUser);
  const first = getFirstItem(order);
  const orderNumber = cleanText(order.order_number || order.quote_number || `AALS-${Date.now()}`, 30);
  const storeNum = cleanText(first.store_num || '');
  const storeName = cleanText(first.store || `Bath & Body Works${storeNum ? ' Store #' + storeNum : ''}`);
  const requestedBy = cleanText(order.user_email || adminUser.email || '');
  const todayIso = new Date().toISOString();
  const memberEmail = cleanText(process.env.CIN7_MEMBER_EMAIL || '');
  const customerEmail = cleanText(process.env.CIN7_CUSTOMER_EMAIL || '');
  const fallbackEmail = cleanText(process.env.CIN7_FALLBACK_EMAIL || process.env.ADMIN_EMAIL || 'orders@aalsusa.com');
  const orderEmail = cleanText(order.user_email || adminUser.email || '');
  const cin7Email = isValidEmail(customerEmail) ? customerEmail : (isValidEmail(orderEmail) ? orderEmail : fallbackEmail);

  const lineItems = (order.items || []).map((item, index) => {
    const code = cleanText(item.cin7_code || item.part || item.vendor_part || '', 100);
    if (!code) return null;

    const qty = Number(item.order_qty || item.qty || 1);
    const comments = [
      item.store_num ? `Store #${item.store_num}` : '',
      item.store ? `Store: ${item.store}` : '',
      item.location ? `Location: ${item.location}` : '',
      item.vendor_part ? `Vendor Part: ${item.vendor_part}` : ''
    ].filter(Boolean).join(' | ');

    return {
      sort: (index + 1) * 10,
      code,
      styleCode: code,
      name: cleanText(item.description || code, 250),
      qty: Number.isFinite(qty) && qty > 0 ? qty : 1,
      lineComments: comments
    };
  }).filter(Boolean);

  if (!lineItems.length) {
    throw new Error('Order has no valid line items to send to Cin7.');
  }

  const salesOrder = {
    reference: orderNumber,
    customerOrderNo: cleanText(order.work_order_number || order.customer_po || first.work_order || first.customer_po || orderNumber, 120),
    stage: process.env.CIN7_DRAFT_STAGE || 'New',
    isApproved: false,

    company: process.env.CIN7_CUSTOMER_COMPANY || 'Bath & Body Works',

    // Cin7 requires these contact fields when MemberId is zero / no existing contact is matched.
    firstName: process.env.CIN7_FIRST_NAME || 'BBW',
    lastName: process.env.CIN7_LAST_NAME || (storeNum ? `Store ${storeNum}` : 'Store'),
    phone: process.env.CIN7_PHONE || '',

    deliveryCompany: storeNum ? `Bath & Body Works Store #${storeNum}` : 'Bath & Body Works',
    deliveryFirstName: process.env.CIN7_FIRST_NAME || 'BBW',
    deliveryLastName: process.env.CIN7_LAST_NAME || (storeNum ? `Store ${storeNum}` : 'Store'),
    deliveryAddress1: cleanText(first.store_address || ''),
    deliveryCity: cleanText(first.store_city || ''),
    deliveryState: cleanText(first.store_state || ''),
    deliveryPostalCode: cleanText(first.store_zip || ''),
    deliveryCountry: cleanText(first.store_country || 'US'),

    billingCompany: process.env.CIN7_CUSTOMER_COMPANY || 'Bath & Body Works',
    billingFirstName: process.env.CIN7_FIRST_NAME || 'BBW',
    billingLastName: process.env.CIN7_LAST_NAME || (storeNum ? `Store ${storeNum}` : 'Store'),
    billingEmail: cin7Email,
    billingCountry: 'US',

    internalComments: cleanText(
      `Created from AALS BBW Catalog as Draft/New. Supabase order: ${orderNumber}. Store: ${storeName}${storeNum ? ' #' + storeNum : ''}. Requested by: ${requestedBy}. Final pricing, tax, shipping, and availability to be confirmed in Cin7. Notes: ${order.notes || ''}`,
      2000
    ),

    lineItems,
    createdDate: todayIso
  };

  // Cin7 requires Email when MemberId is 0.
  // MemberEmail is optional and only sent when explicitly configured as a valid e-mail.
  salesOrder.email = cin7Email;
  if (isValidEmail(memberEmail)) salesOrder.memberEmail = memberEmail;

  return salesOrder;
}

// ─── Existing product/catalog endpoints ──────────────────────────────────────

app.get('/api/categories', async (req, res) => {
  try {
    const products = await fetchAllPages('products', '&fields=ID,SKU,Category');
    const cats = [...new Set(products.map(p => p.Category).filter(Boolean))].sort();
    res.json({ count: cats.length, categories: cats });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/products', async (req, res) => {
  try {
    const { category, raw } = req.query;
    const params = category ? `where=Category%3D'${encodeURIComponent(category)}'` : '';
    const products = await fetchAllPagesSafe('products', params);
    const normalized = raw === '1' ? products : products.map(normalizeCin7Product);
    res.json({ success: true, count: normalized.length, products: normalized });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/product-sample', async (req, res) => {
  try {
    const data = await cin7Fetch(`${CIN7_BASE_URL}/products?rows=5&page=1`);
    const items = Array.isArray(data)
      ? data
      : data.ProductList || data.Products || [];
    res.json({
      success: true,
      count: items.length,
      fields: items[0] ? Object.keys(items[0]) : [],
      sample: items.slice(0, 5)
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

require('./bbw-catalog-products').install(app, {
  verifyCatalogUser, verifyAdmin, supabaseRest, serviceKey: SUPABASE_SERVICE_ROLE_KEY,
  cin7Fetch, baseUrl: CIN7_BASE_URL, normalizeCin7Product
});

app.get('/api/product-details/:code', async (req, res) => {
  try {
    const code = String(req.params.code || '').replace(/'/g, "''");
    const data = await cin7Fetch(`${CIN7_BASE_URL}/products?rows=10&page=1&where=code%3D'${encodeURIComponent(code)}'`);
    const items = Array.isArray(data)
      ? data
      : data.ProductList || data.Products || [];
    const normalized = items.map(normalizeCin7Product);
    res.json({ success: true, count: normalized.length, products: normalized });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/catalog-code-index', async (req, res) => {
  try {
    const { includeRaw = '0' } = req.query;
    const products = await fetchAllPagesSafe('products', '');
    const normalized = products.map(normalizeCin7Product);

    const index = {};
    normalized.forEach(p => {
      const keys = [
        p.code,
        p.sku,
        ...(p.optionCodes || []),
        p.specs?.supplierCode,
        p.specs?.styleCode,
        p.barcode
      ].filter(Boolean);

      [...new Set(keys.map(k => String(k).trim()).filter(Boolean))].forEach(key => {
        index[key.toUpperCase()] = {
          id: p.id,
          code: p.code,
          sku: p.sku,
          name: p.name,
          image: p.image,
          images: p.images,
          description: p.description,
          descriptionHtml: p.descriptionHtml,
          pdfDescription: p.pdfDescription,
          pdfDescriptionHtml: p.pdfDescriptionHtml,
          brand: p.brand,
          category: p.category,
          specs: p.specs,
          optionCodes: p.optionCodes,
          productOptions: p.productOptions,
          raw: includeRaw === '1' ? p.raw : undefined
        };
      });
    });

    res.json({
      success: true,
      count: Object.keys(index).length,
      productCount: normalized.length,
      index
    });
  } catch (err) {
    sendCin7SyncError(res, err);
  }
});

function normalizeStockUnitsV26(stockUnits) {
  const bySku = new Map();

  (Array.isArray(stockUnits) ? stockUnits : []).forEach(unit => {
    const sku = String(unit.code || unit.Code || unit.sku || unit.SKU || '').trim();
    if (!sku) return;

    const key = sku.toUpperCase();
    if (!bySku.has(key)) {
      bySku.set(key, {
        id: unit.productOptionId || unit.ProductOptionId || unit.productId || unit.ProductId || null,
        productId: unit.productId || unit.ProductId || null,
        productOptionId: unit.productOptionId || unit.ProductOptionId || null,
        sku,
        styleCode: unit.styleCode || unit.StyleCode || '',
        barcode: unit.barcode || unit.Barcode || '',
        name: unit.productName || unit.ProductName || '',
        availableQty: 0,
        stockOnHandQty: 0,
        openSalesQty: 0,
        incomingQty: 0,
        virtualQty: 0,
        holdingQty: 0,
        branches: new Map(),
        lastUpdated: unit.modifiedDate || unit.ModifiedDate || null
      });
    }

    const record = bySku.get(key);
    const available = Number(unit.available ?? unit.Available ?? 0) || 0;
    const onHand = Number(unit.stockOnHand ?? unit.StockOnHand ?? 0) || 0;
    const openSales = Number(unit.openSales ?? unit.OpenSales ?? 0) || 0;
    const incoming = Number(unit.incoming ?? unit.Incoming ?? 0) || 0;
    const virtualQty = Number(unit.virtual ?? unit.Virtual ?? 0) || 0;
    const holding = Number(unit.holding ?? unit.Holding ?? 0) || 0;
    const branch = String(unit.branchName || unit.BranchName || 'Unknown').trim() || 'Unknown';

    record.availableQty += available;
    record.stockOnHandQty += onHand;
    record.openSalesQty += openSales;
    record.incomingQty += incoming;
    record.virtualQty += virtualQty;
    record.holdingQty += holding;
    if (!record.name) record.name = unit.productName || unit.ProductName || '';
    if (!record.barcode) record.barcode = unit.barcode || unit.Barcode || '';
    if (!record.styleCode) record.styleCode = unit.styleCode || unit.StyleCode || '';

    if (!record.branches.has(branch)) {
      record.branches.set(branch, { branch, branchId: unit.branchId ?? unit.BranchId ?? null, qty: 0, stockOnHand: 0, openSales: 0, incoming: 0 });
    }
    const branchRecord = record.branches.get(branch);
    branchRecord.qty += available;
    branchRecord.stockOnHand += onHand;
    branchRecord.openSales += openSales;
    branchRecord.incoming += incoming;

    const modified = unit.modifiedDate || unit.ModifiedDate;
    if (modified && (!record.lastUpdated || new Date(modified) > new Date(record.lastUpdated))) {
      record.lastUpdated = modified;
    }
  });

  return [...bySku.values()].map(record => ({
    ...record,
    branchStock: [...record.branches.values()],
    branches: undefined,
    lastUpdated: record.lastUpdated || new Date().toISOString()
  }));
}

// v37: one stock rule for Catalog checkout and commercially approved B2B orders.
const INVENTORY_BRANCH_V37 = AALS_BRANCH;
async function withInventoryDeadlineV37(promise){let timer;try{return await Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('Cin7 inventory request timed out.')),45000)})]);}finally{clearTimeout(timer);}}
let inventoryPendingV37 = null;
const inventoryOrderPendingV37 = new Map();
async function inventorySnapshotV37() {
  if (!inventoryPendingV37) {
    inventoryPendingV37 = (async () => {
      let timer;
      try {
        return await Promise.race([
          fetchAllPagesSafe('Stock').then(normalizeStockUnitsV26),
          new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Cin7 inventory request timed out.')), 45000); })
        ]);
      } finally { clearTimeout(timer); inventoryPendingV37 = null; }
    })();
  }
  return inventoryPendingV37;
}
async function importedInventoryV37(rows) {
  const eligible = rows.filter(needsInitialInventory);
  if (!eligible.length) return rows;
  let stock, warning = '';
  try { stock = await inventorySnapshotV37(); } catch(error) { warning = error.message; }
  for (const row of eligible) {
    const decision = warning ? unavailable(warning, INVENTORY_BRANCH_V37)
      : evaluateInventory(row.items, stock, {branch:INVENTORY_BRANCH_V37, cin7Order:row.cin7_payload});
    // Cin7 document approval reserves inventory; team authorization in Operations
    // remains a separate required action for imported B2B orders.
    row.status = initialStatus(row,decision);
    row.notes = inventoryNotes(row.notes, decision, !isCatalog(row));
  }
  return rows;
}
async function inventoryPatchV37(row, patch, token) {
  const path = 'orders?id=eq.'+encodeURIComponent(row.id)+'&status=eq.'+encodeURIComponent(row.status)
    +(row.updated_at ? '&updated_at=eq.'+encodeURIComponent(row.updated_at) : '');
  // The caller's visibility is checked with RLS before using the server-only key.
  // Only the inventory status of an already approved order can be changed.
  if (!SUPABASE_SERVICE_ROLE_KEY) return supabaseRest(path,{method:'PATCH',headers:{Prefer:'return=representation'},body:JSON.stringify(patch)},token);
  const response = await fetch(SUPABASE_URL.replace(/\/$/,'')+'/rest/v1/'+path,{
    method:'PATCH',headers:{apikey:SUPABASE_SERVICE_ROLE_KEY,Authorization:'Bearer '+SUPABASE_SERVICE_ROLE_KEY,'Content-Type':'application/json',Prefer:'return=representation'},body:JSON.stringify(patch)
  });
  if (!response.ok) throw new Error('The inventory status could not be saved. Check the Render inventory write configuration.');
  return response.json();
}
async function applyApprovedInventoryV37(row, token, stockSnapshot = null) {
  if (!canRecheck(row)) return {success:true,changed:false,status:row.status};
  const id=String(row.id);
  if (inventoryOrderPendingV37.has(id)) return inventoryOrderPendingV37.get(id);
  const work=(async()=>{
    // Start conservatively so a failed check never leaves an order ready to pick.
    const pending = unavailable('Stock verification is pending.', INVENTORY_BRANCH_V37);
    const claimed = await inventoryPatchV37(row,{status:'waiting_materials',notes:inventoryNotes(row.notes,pending),updated_at:new Date().toISOString()},token);
    if (!Array.isArray(claimed) || !claimed[0]) return {success:true,changed:false,status:row.status,message:'The order changed while its inventory was being checked.'};
    const current=claimed[0];
    let decision;
    try {
      let cin7Order = row.cin7_payload || null;
      const cin7Id = row.cin7_order_id || cin7Order?.Id || cin7Order?.id;
      if (cin7Id && /^\d+$/.test(String(cin7Id))) {
        // Use the current Cin7 quantities and branch, including its own reservations.
        const latest=await withInventoryDeadlineV37(cin7Fetch(CIN7_BASE_URL+'/SalesOrders/'+encodeURIComponent(cin7Id)));
        cin7Order = Array.isArray(latest) ? latest[0] : (latest.SalesOrder || latest);
        if (cin7IsVoidOrderV25(cin7Order) || pickFirst(cin7Order,['DispatchedDate','dispatchedDate'])) throw new Error('The Cin7 order is void or dispatched; manual status review is required.');
      }
      const lines=cin7Order ? normalizeCin7LineItems(cin7Order) : current.items;
      decision=evaluateInventory(lines,stockSnapshot || await inventorySnapshotV37(),{branch:INVENTORY_BRANCH_V37,cin7Order});
    } catch(error) { decision=unavailable(error.message,INVENTORY_BRANCH_V37); }
    const saved = await inventoryPatchV37(current,{status:decision.status,notes:inventoryNotes(current.notes,decision),updated_at:new Date().toISOString()},token);
    return {success:true,changed:!!saved?.length,status:saved?.[0]?.status || current.status,inventory:decision};
  })().finally(()=>inventoryOrderPendingV37.delete(id));
  inventoryOrderPendingV37.set(id,work);
  return work;
}
async function reconcileApprovedInventoryV37(rows, token, limit = Infinity) {
  let updated=0;
  // Only the new import workflow is reconciled; historical/manual statuses are
  // preserved. Approval in the updated portal also classifies the order directly.
  const eligible=rows.filter(row=>canRecheck(row) && (String(row.notes||'').includes('[AALS INVENTORY V37]') || isCatalog(row)));
  if (!eligible.length) return updated;
  if (Number.isFinite(limit)) {
    eligible.sort((a,b) => (Date.parse(a.updated_at) || 0) - (Date.parse(b.updated_at) || 0));
  }
  let stock;
  try { stock=await inventorySnapshotV37(); }
  catch (error) {
    if (Number.isFinite(limit)) {
      console.warn('Scheduled inventory recheck deferred:', error.message);
      return updated;
    }
  }
  for (const row of eligible.slice(0, limit)) {
    if (Number.isFinite(limit) && Date.now() < cin7BlockedUntil) break;
    try { const result=await applyApprovedInventoryV37(row,token,stock); if(result.changed)updated++; }
    catch(error) { console.warn('Inventory classification deferred for order '+row.id+': '+error.message); }
  }
  return updated;
}
app.post('/api/order-inventory-check',async(req,res)=>{
  try {
    await verifyCatalogUser(req);
    let decision;
    try { decision=evaluateInventory(req.body?.items,await inventorySnapshotV37(),{branch:INVENTORY_BRANCH_V37}); }
    catch(error) { decision=unavailable(error.message,INVENTORY_BRANCH_V37); }
    res.json({success:true,inventory:decision});
  } catch(error) { res.status(403).json({success:false,error:'A valid signed-in session is required for the inventory check.'}); }
});
app.post('/api/apply-order-inventory-status',async(req,res)=>{
  try {
    await verifyCatalogUser(req);
    const id=String(req.body?.order_id || '');
    if (!/^[0-9a-f-]{36}$/i.test(id)) return res.status(400).json({success:false,error:'A valid Operations order ID is required.'});
    const token=getAuthToken(req);
    const rows=await supabaseRest('orders?select=*&id=eq.'+encodeURIComponent(id)+'&limit=1',{},token);
    if (!rows?.[0]) return res.status(404).json({success:false,error:'This order is not available to the signed-in user.'});
    res.json(await applyApprovedInventoryV37(rows[0],token));
  } catch(error) { res.status(500).json({success:false,error:'Approval remains saved. Inventory status needs review. '+error.message}); }
});


app.post('/api/recheck-workflow-inventory',async(req,res)=>{
 try{await verifyAdmin(req);const token=getAuthToken(req);const rows=await fetchOperationsOrdersV25(token);
 const updated=await reconcileApprovedInventoryV37(rows,token);res.json({success:true,updated});
 }catch(error){res.status(500).json({success:false,error:error.message});}
});
app.get('/api/stock', async (req, res) => {
  try {
    const { branch } = req.query;
    const stockData = await fetchAllPagesSafe('Stock');
    const branchTerm = String(branch || '').trim().toLowerCase();
    const filtered = branchTerm
      ? stockData.filter(unit => String(unit.branchName || unit.BranchName || '').toLowerCase().includes(branchTerm))
      : stockData;
    const normalized = normalizeStockUnitsV26(filtered);

    res.json({ success: true, count: normalized.length, stock: normalized });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/stock/:sku', async (req, res) => {
  try {
    const sku = String(req.params.sku || '').trim();
    const where = `where=${encodeURIComponent(`Code='${sku.replace(/'/g, "''")}'`)}`;
    const items = await fetchAllPagesSafe('Stock', where);
    const normalized = normalizeStockUnitsV26(items);
    if (!normalized.length) return res.json({ success: true, sku, availableQty: 0, stockOnHandQty: 0, openSalesQty: 0, incomingQty: 0, branchStock: [] });
    res.json({ success: true, ...normalized[0] });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/catalog', async (req, res) => {
  try {
    const { category, includeStock = '1', raw } = req.query;
    const params = category ? `where=Category%3D'${encodeURIComponent(category)}'` : '';

    // Safer call: Cin7 Omni can reject unsupported `fields` parameters.
    // We fetch the product object as-is, then normalize image/spec fields in the proxy.
    const products = await fetchAllPagesSafe('products', params);

    let stockData = [];
    let stockError = null;
    if (includeStock !== '0') {
      try {
        stockData = await fetchAllPagesSafe('Stock');
      } catch (stockErr) {
        stockError = stockErr.message;
      }
    }

    const stockMap = {};
    normalizeStockUnitsV26(stockData).forEach(item => {
      stockMap[String(item.sku || '').toUpperCase()] = item;
    });

    const enriched = products.map(p => {
      const normalized = normalizeCin7Product(p);
      const stock = stockMap[String(normalized.sku || '').toUpperCase()] || stockMap[String(normalized.code || '').toUpperCase()] || {};
      return {
        ...normalized,
        availableQty: stock.availableQty ?? null,
        stockOnHandQty: stock.stockOnHandQty ?? null,
        openSalesQty: stock.openSalesQty ?? null,
        incomingQty: stock.incomingQty ?? null,
        branchStock: stock.branchStock ?? [],
        stockLastUpdated: new Date().toISOString(),
        raw: raw === '1' ? p : undefined
      };
    });

    res.json({
      success: true,
      count: enriched.length,
      products: enriched,
      stockWarning: stockError
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/branches', async (req, res) => {
  try {
    const data = await cin7Fetch(`${CIN7_BASE_URL}/ref/branch`);
    res.json({ success: true, branches: data.BranchList || data || [] });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ─── Shipping rates endpoint, preserved from current proxy ───────────────────

require('./tapestry-shipping').install(app, { fetch, verifyCatalogUser });

app.post('/api/shipping-rates', async (req, res) => {
  try {
    const { toPostalCode, toCountry, weightLbs } = req.body;
    if (!toPostalCode) return res.status(400).json({ success: false, error: 'toPostalCode required' });

    const SS_KEY = process.env.SS_KEY;
    const SS_SECRET = process.env.SS_SECRET;
    if (!SS_KEY || !SS_SECRET) {
      return res.status(400).json({ success: false, error: 'ShipStation credentials are not configured.' });
    }

    const ssAuth = Buffer.from(`${SS_KEY}:${SS_SECRET}`).toString('base64');
    const carriersRes = await fetch('https://ssapi.shipstation.com/carriers', {
      headers: { 'Authorization': `Basic ${ssAuth}`, 'Content-Type': 'application/json' }
    });
    const carriersData = await carriersRes.json();
    const carriers = Array.isArray(carriersData) ? carriersData : [];

    const weight = weightLbs || 1;
    const rateRequests = carriers.map(carrier =>
      fetch('https://ssapi.shipstation.com/shipments/getrates', {
        method: 'POST',
        headers: { 'Authorization': `Basic ${ssAuth}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          carrierCode: carrier.code,
          fromPostalCode: '33325',
          toCountry: toCountry || 'US',
          toPostalCode,
          weight: { value: weight, units: 'pounds' },
          dimensions: { units: 'inches', length: 12, width: 10, height: 8 }
        })
      }).then(r => r.json()).catch(() => [])
    );

    const allRates = await Promise.all(rateRequests);
    const flatRates = allRates.flat().filter(r => r && r.shipmentCost !== undefined);
    flatRates.sort((a, b) => (a.shipmentCost + a.otherCost) - (b.shipmentCost + b.otherCost));

    const top5 = flatRates.slice(0, 5).map(r => ({
      carrier: r.carrierCode,
      service: r.serviceName,
      cost: parseFloat((r.shipmentCost + r.otherCost).toFixed(2)),
      days: r.transitDays || null
    }));

    res.json({ success: true, rates: top5 });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});



// ─── Cin7 → Operations import helpers ────────────────────────────────────────

function getAuthToken(req) {
  const auth = req.headers.authorization || '';
  return auth.startsWith('Bearer ') ? auth.slice(7) : '';
}

async function supabaseRest(path, options = {}, token = '') {
  if (!SUPABASE_URL || !SUPABASE_ANON_KEY) {
    throw new Error('Proxy missing SUPABASE_URL or SUPABASE_ANON_KEY environment variables.');
  }

  const url = `${SUPABASE_URL.replace(/\/$/, '')}/rest/v1/${path.replace(/^\//, '')}`;
  const headers = {
    apikey: SUPABASE_ANON_KEY,
    Authorization: token ? `Bearer ${token}` : `Bearer ${SUPABASE_ANON_KEY}`,
    'Content-Type': 'application/json',
    Prefer: 'return=representation',
    ...(options.headers || {})
  };

  const response = await fetch(url, { ...options, headers });
  const text = await response.text();

  let data;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }

  if (!response.ok) {
    throw new Error(`Supabase REST error ${response.status}: ${typeof data === 'string' ? data : JSON.stringify(data)}`);
  }

  return data;
}

function normalizeCin7OrderList(data) {
  if (Array.isArray(data)) return data;
  return data?.SalesOrderList
    || data?.SalesOrders
    || data?.Orders
    || data?.OrderList
    || data?.Data
    || data?.data
    || [];
}

function normalizeCin7LineItems(order) {
  const rawItems =
    order.LineItems
    || order.lineItems
    || order.Items
    || order.items
    || order.OrderLines
    || order.orderLines
    || [];

  return (Array.isArray(rawItems) ? rawItems : []).map((line, index) => {
    const code = cleanText(pickFirst(line, [
      'Code', 'code', 'ProductCode', 'productCode', 'SKU', 'Sku', 'sku',
      'OptionCode', 'optionCode', 'ItemCode', 'itemCode'
    ]), 100);

    const description = cleanText(pickFirst(line, [
      'Name', 'name', 'ProductName', 'productName', 'Description', 'description',
      'ItemDescription', 'itemDescription'
    ]), 500);

    const qtyRaw = pickFirst(line, ['Qty', 'qty', 'Quantity', 'quantity', 'OrderedQty', 'orderedQty']);
    const qty = Number(qtyRaw || 1) || 1;

    return {
      store: cleanText(pickFirst(order, ['Company', 'company', 'Customer', 'customer', 'CustomerName', 'customerName']), 120),
      store_num: cleanText(pickFirst(order, ['Reference', 'reference', 'CustomerReference', 'customerReference']), 80),
      store_address: cleanText(pickFirst(order, ['DeliveryAddress1', 'deliveryAddress1', 'ShipAddress1', 'shipAddress1']), 180),
      store_city: cleanText(pickFirst(order, ['DeliveryCity', 'deliveryCity', 'ShipCity', 'shipCity']), 80),
      store_state: cleanText(pickFirst(order, ['DeliveryState', 'deliveryState', 'ShipState', 'shipState']), 40),
      store_zip: cleanText(pickFirst(order, ['DeliveryPostalCode', 'deliveryPostalCode', 'ShipPostCode', 'shipPostCode']), 30),
      store_country: cleanText(pickFirst(order, ['DeliveryCountry', 'deliveryCountry', 'ShipCountry', 'shipCountry']), 50),
      part: code || `CIN7-LINE-${index + 1}`,
      cin7_code: code,
      vendor_part: cleanText(pickFirst(line, ['SupplierCode', 'supplierCode', 'VendorPart', 'vendorPart']), 100),
      description: description || 'Cin7 imported line item',
      order_qty: qty,
      location: cleanText(pickFirst(line, ['Location', 'location', 'Bin', 'bin']), 120),
      cin7_line_payload: line
    };
  });
}


// v25: Cin7 exposes two different concepts on Sales Orders:
// - Status: the document-level state (for example, Void)
// - Stage: the operational stage (for example, New)
// A void document must always win over its stage so it cannot be re-imported
// into Operations as active work.
function cin7DocumentStatusV25(order) {
  return cleanText(pickFirst(order, [
    'Status', 'status', 'OrderStatus', 'orderStatus',
    'SalesOrderStatus', 'salesOrderStatus', 'Cin7Status', 'cin7Status'
  ]), 100);
}

function cin7StageV25(order) {
  return cleanText(pickFirst(order, ['Stage', 'stage']), 100);
}

function cin7IsVoidOrderV25(order) {
  const explicitVoid = pickFirst(order, ['IsVoid', 'isVoid', 'Void', 'void']);
  if (explicitVoid === true || explicitVoid === 1) return true;
  if (/^(true|1|yes)$/i.test(String(explicitVoid || '').trim())) return true;

  const documentStatus = cin7DocumentStatusV25(order);
  return /^(void|voided)$/i.test(documentStatus);
}


function normalizeCin7SalesOrderForOperations(order, adminUser) {
  const id = String(pickFirst(order, [
    'Id', 'ID', 'id', 'SalesOrderID', 'salesOrderId', 'OrderId', 'orderId'
  ]) || '');

  const code = cleanText(pickFirst(order, [
    'Code', 'code', 'OrderNumber', 'orderNumber', 'Number', 'number',
    'SalesOrderNumber', 'salesOrderNumber', 'InvoiceNumber', 'invoiceNumber'
  ]), 100);

  const reference = cleanText(pickFirst(order, [
    // Cin7 Sales Orders list uses Ref. This is the number AALS wants to track.
    'Ref', 'ref', 'SalesOrderRef', 'salesOrderRef', 'SalesOrderReference', 'salesOrderReference',
    'Reference', 'reference', 'CustomerReference', 'customerReference',
    'CustomerOrderNo', 'customerOrderNo', 'PONumber', 'poNumber', 'PO'
  ]), 160);

  const documentStatus = cin7DocumentStatusV25(order);
  const stage = cin7StageV25(order);
  const operationalState = stage || documentStatus;
  const status = cin7IsVoidOrderV25(order)
    ? 'cancelled'
    : (operationalState ? operationalState.toLowerCase().replace(/\s+/g, '_') : 'imported_from_cin7');

  const createdAt = pickFirst(order, [
    'CreatedDate', 'createdDate', 'CreatedAt', 'createdAt', 'Date', 'date',
    'OrderDate', 'orderDate'
  ]) || new Date().toISOString();

  const updatedAt = pickFirst(order, [
    'ModifiedDate', 'modifiedDate', 'UpdatedAt', 'updatedAt', 'LastModifiedDate',
    'lastModifiedDate'
  ]) || new Date().toISOString();

  const customerName = cleanText(pickFirst(order, [
    'Company', 'company', 'Customer', 'customer', 'CustomerName', 'customerName',
    'AccountName', 'accountName', 'BillingCompany', 'billingCompany',
    'DeliveryCompany', 'deliveryCompany'
  ]), 180);

  const customerEmail = cleanText(pickFirst(order, [
    'Email', 'email', 'CustomerEmail', 'customerEmail', 'BillingEmail', 'billingEmail',
    'ContactEmail', 'contactEmail'
  ]), 180);

  const memberName = cleanText(pickFirst(order, [
    'Member', 'member', 'MemberName', 'memberName', 'SalesRep', 'salesRep',
    'SalesRepresentative', 'salesRepresentative'
  ]), 180);

  const createdBy = cleanText(pickFirst(order, [
    'CreatedBy', 'createdBy', 'User', 'user', 'EnteredBy', 'enteredBy'
  ]), 180);

  const displayNumber = reference || code || id || `CIN7-${Date.now()}`;
  const prefixedDisplayNumber = /^cin7/i.test(displayNumber) ? displayNumber : (reference ? `Cin7 Ref #${displayNumber}` : `Cin7 #${displayNumber}`);

  let items = normalizeCin7LineItems(order);
  if (!items.length) {
    items = [{
      store: customerName || 'Cin7 Customer',
      store_num: reference || code || id,
      store_address: cleanText(pickFirst(order, ['DeliveryAddress1','deliveryAddress1','ShipAddress1','shipAddress1']), 180),
      store_city: cleanText(pickFirst(order, ['DeliveryCity','deliveryCity','ShipCity','shipCity']), 80),
      store_state: cleanText(pickFirst(order, ['DeliveryState','deliveryState','ShipState','shipState']), 40),
      store_zip: cleanText(pickFirst(order, ['DeliveryPostalCode','deliveryPostalCode','ShipPostCode','shipPostCode']), 30),
      store_country: cleanText(pickFirst(order, ['DeliveryCountry','deliveryCountry','ShipCountry','shipCountry']), 50),
      part: code || reference || id || 'CIN7-ORDER',
      cin7_code: code,
      vendor_part: '',
      description: `Imported Cin7 Sales Order ${displayNumber}`,
      order_qty: 1,
      location: 'Cin7',
      cin7_line_payload: null
    }];
  } else {
    items = items.map(item => ({
      ...item,
      store: item.store || customerName || 'Cin7 Customer',
      store_num: item.store_num || reference || code || id
    }));
  }

  const total = Number(pickFirst(order, [
    'Total', 'total', 'GrandTotal', 'grandTotal', 'OrderTotal', 'orderTotal',
    'TotalIncTax', 'totalIncTax'
  ]) || 0) || null;

  return {
    order_number: prefixedDisplayNumber,
    reference: reference || displayNumber,
    ref: reference || displayNumber,
    user_email: customerEmail || customerName || 'Imported from Cin7',
    created_by_email: 'Imported from Cin7',
    requested_by: customerName || customerEmail || 'Cin7',
    items,
    notes: [
      'Imported from Cin7.',
      customerName ? `Customer: ${customerName}` : '',
      customerEmail ? `Customer email: ${customerEmail}` : '',
      memberName ? `Member/Sales rep: ${memberName}` : '',
      createdBy ? `Cin7 created by: ${createdBy}` : '',
      reference ? `Reference: ${reference}` : '',
      documentStatus ? `Cin7 document status: ${documentStatus}` : '',
      stage ? `Cin7 stage: ${stage}` : ''
    ].filter(Boolean).join('\n'),
    subtotal: null,
    tax: null,
    shipping: null,
    estimated_total: total,
    status,
    source: 'cin7',
    external_source: 'cin7_sales_orders',
    external_id: id || reference || code,
    external_number: displayNumber,
    cin7_order_id: id,
    cin7_order_number: code || displayNumber,
    cin7_ref_number: reference || displayNumber,
    cin7_status: documentStatus || status,
    cin7_stage: stage,
    cin7_reference: reference || displayNumber,
    cin7_customer_name: customerName,
    cin7_customer_email: customerEmail,
    cin7_member_name: memberName,
    cin7_created_by: createdBy,
    imported_from_cin7: true,
    imported_at: new Date().toISOString(),
    cin7_payload: order,
    created_at: createdAt,
    updated_at: updatedAt
  };
}


function cin7CreatedMillisV14(order) {
  const raw = pickFirst(order, [
    'CreatedDate', 'createdDate', 'CreatedAt', 'createdAt', 'Date', 'date',
    'OrderDate', 'orderDate'
  ]);
  const d = new Date(raw || 0);
  return Number.isFinite(d.getTime()) ? d.getTime() : 0;
}

function cin7RefValueV14(order) {
  const v = cleanText(pickFirst(order, [
    'Ref', 'ref', 'SalesOrderRef', 'salesOrderRef', 'SalesOrderReference', 'salesOrderReference',
    'Reference', 'reference', 'CustomerReference', 'customerReference',
    'CustomerOrderNo', 'customerOrderNo', 'PONumber', 'poNumber', 'PO',
    'Code', 'code'
  ]), 160);
  return v || '';
}

function cin7RefNumericV14(order) {
  const m = String(cin7RefValueV14(order)).match(/(\d+)/);
  return m ? parseInt(m[1], 10) : -1;
}

function sortCin7SalesOrdersLikeCin7V14(items) {
  return (items || []).slice().sort((a, b) => {
    const cd = cin7CreatedMillisV14(b) - cin7CreatedMillisV14(a);
    if (cd !== 0) return cd;
    const rn = cin7RefNumericV14(b) - cin7RefNumericV14(a);
    if (rn !== 0) return rn;
    return String(cin7RefValueV14(b)).localeCompare(String(cin7RefValueV14(a)));
  });
}

async function fetchCin7SalesOrdersForImport({ rows = 250, where = '' } = {}) {
  const safeRows = Math.min(Math.max(parseInt(rows, 10) || 250, 1), 250);
  const all = [];
  let page = 1;
  let lastId = 0;
  const seenPages = new Set();

  // The sync window uses ID pagination so edits that remove an order from the
  // window cannot shift the remaining rows past an offset.
  while (true) {
    const filters = where ? '&order=id%20asc&where=' + encodeURIComponent(where + ' AND id>' + lastId) : '';
    const url = `${CIN7_BASE_URL}/SalesOrders?rows=${safeRows}&page=${page}${filters}`;
    const data = await cin7Fetch(url);
    const items = normalizeCin7OrderList(data);

    if (!items.length) break;
    if (where) {
      for (const item of items) {
        const id = Number(pickFirst(item, ['Id', 'ID', 'id', 'SalesOrderID']));
        if (!Number.isSafeInteger(id) || id <= lastId) {
          throw new Error('Cin7 returned out-of-order Sales Order IDs. The sync cursor was not advanced.');
        }
        lastId = id;
      }
    } else {
      const fingerprint = JSON.stringify(items.map(item => pickFirst(item, ['Id','ID','id','SalesOrderID','Code','Ref'])));
      if (seenPages.has(fingerprint)) throw new Error('Cin7 repeated a results page; sync stopped to avoid an incomplete import.');
      seenPages.add(fingerprint);
      page++;
    }

    all.push(...items);
    if (where && items.length < safeRows) break;
    await sleep(350);
  }

  return sortCin7SalesOrdersLikeCin7V14(all);
}


function parseCin7SyncDateV17(value, fallback) {
  const raw = String(value || '').trim();
  if (!raw) return fallback;
  const d = new Date(raw + (raw.length === 10 ? 'T00:00:00' : ''));
  return Number.isFinite(d.getTime()) ? d : fallback;
}

function cin7OrderDateForSyncV17(order) {
  const raw = pickFirst(order, [
    'CreatedDate', 'createdDate', 'CreatedAt', 'createdAt',
    'Date', 'date', 'OrderDate', 'orderDate'
  ]);
  if (!raw) return null;
  const d = new Date(raw);
  return Number.isFinite(d.getTime()) ? d : null;
}

function filterCin7OrdersByDateRangeV17(orders, startDate, endDateExclusive = null) {
  return (orders || []).filter(order => {
    const d = cin7OrderDateForSyncV17(order);
    if (!d) return false;
    if (d < startDate) return false;
    // v23: open-ended sync. If no explicit end date is provided, do not cap future/current records.
    if (endDateExclusive && d >= endDateExclusive) return false;
    return true;
  });
}

function cin7ReferenceKeysV25(order) {
  const preferredRef = cin7RefValueV14(order);
  const fallbackCode = cleanText(pickFirst(order, [
    'Code', 'code', 'OrderNumber', 'orderNumber', 'Number', 'number',
    'SalesOrderNumber', 'salesOrderNumber'
  ]), 160);

  return [...new Set([preferredRef || fallbackCode]
    .map(normalizeRefLooseV24)
    .filter(Boolean))];
}

function operationsReferenceKeysV25(order) {
  return [...new Set([
    order?.order_number,
    order?.reference,
    order?.ref,
    order?.external_number,
    order?.cin7_ref_number,
    order?.cin7_reference
  ].map(normalizeRefLooseV24).filter(Boolean))];
}

function operationsRowsMatchingCin7V25(existingRows, cin7Order) {
  const refKeys = new Set(cin7ReferenceKeysV25(cin7Order));
  const cin7Id = String(pickFirst(cin7Order, [
    'Id', 'ID', 'id', 'SalesOrderID', 'salesOrderId', 'OrderId', 'orderId'
  ]) || '').trim();

  return (existingRows || []).filter(row => {
    // A reference or legacy order number must never override a known identity.
    const linkedIds = [...new Set([
      row?.cin7_order_id,
      String(row?.external_source || '') === 'cin7_sales_orders' ? row?.external_id : null
    ].filter(value => value != null && String(value).trim() !== '').map(value => String(value).trim()))];
    if (cin7Id && linkedIds.length) {
      return linkedIds.every(id => id === cin7Id);
    }
    // Reference matching is reserved for records not linked to another Cin7 order.
    return operationsReferenceKeysV25(row).some(key => refKeys.has(key));
  });
}

async function fetchOperationsOrdersV25(token) {
  const pageSize = 200;
  const allRows = [];

  for (let offset = 0; ; offset += pageSize) {
    const page = await supabaseRest(
      `orders?select=*&order=id.asc&limit=${pageSize}&offset=${offset}`,
      { method: 'GET' },
      token
    );
    const rows = Array.isArray(page) ? page : [];
    allRows.push(...rows);
    if (rows.length < pageSize) break;
  }

  return allRows;
}

// Complete external identifiers only; preserve Operations references and workflow data.
function cin7IdentityPatchV33(row, order) {
  const id = String(pickFirst(order, ['Id','ID','id','SalesOrderID','salesOrderId','OrderId','orderId']) || '').trim();
  const linkedId = String(row?.cin7_order_id || '').trim();
  if (!id || (linkedId && linkedId !== id)) return { conflict: true, patch: {} };
  const importedId = row?.external_source === 'cin7_sales_orders' ? String(row.external_id || '').trim() : '';
  if (importedId && importedId !== id) return { conflict: true, patch: {} };
  const code = cleanText(pickFirst(order, ['Code','code','OrderNumber','orderNumber','Number','number','SalesOrderNumber','salesOrderNumber']), 160);
  const reference = cin7RefValueV14(order);
  const patch = {};
  if (linkedId !== id) patch.cin7_order_id = id;
  if (code && String(row?.cin7_order_number || '') !== code) patch.cin7_order_number = code;
  if (reference && String(row?.cin7_reference || '') !== reference) patch.cin7_reference = reference;
  return { conflict: false, patch };
}
async function linkExistingCin7OrderV33(row, order, token) {
  const result = cin7IdentityPatchV33(row, order);
  if (result.conflict || !row?.id || !Object.keys(result.patch).length) return { updated: 0, conflict: result.conflict };
  // Guard against another writer assigning a different Cin7 order during the sync.
  const guard = row.cin7_order_id == null ? '&cin7_order_id=is.null' : '&cin7_order_id=eq.' + encodeURIComponent(String(row.cin7_order_id));
  const saved = await supabaseRest('orders?id=eq.' + encodeURIComponent(row.id) + guard,
    { method: 'PATCH', headers: { Prefer: 'return=representation' }, body: JSON.stringify(result.patch) }, token);
  if (!Array.isArray(saved) || saved.length !== 1) throw new Error('Cin7 link changed during sync; refresh and retry.');
  Object.assign(row, result.patch);
  return { updated: 1, conflict: false };
}

async function patchOperationsOrderCancelledV25(row, token) {
  if (!row?.id) return 0;
  const updated = await supabaseRest(
    `orders?id=eq.${encodeURIComponent(row.id)}`,
    {
      method: 'PATCH',
      headers: { Prefer: 'return=representation' },
      body: JSON.stringify({
        status: 'cancelled',
        updated_at: new Date().toISOString()
      })
    },
    token
  );
  return Array.isArray(updated) ? updated.length : 0;
}

async function reconcileVoidCin7OrdersV25(voidOrders, existingRows, token) {
  const matchesById = new Map();
  for (const cin7Order of (voidOrders || [])) {
    for (const row of operationsRowsMatchingCin7V25(existingRows, cin7Order)) {
      if (row?.id && String(row.status || '').toLowerCase() !== 'cancelled') {
        matchesById.set(String(row.id), row);
      }
    }
  }

  const rows = [...matchesById.values()];
  let cancelled = 0;
  for (let index = 0; index < rows.length; index += 8) {
    const batch = rows.slice(index, index + 8);
    const results = await Promise.all(batch.map(row => patchOperationsOrderCancelledV25(row, token)));
    cancelled += results.reduce((sum, count) => sum + count, 0);
  }
  return cancelled;
}

// ─── Import Cin7 Sales Orders into Operations Portal ─────────────────────────


// Read-only statement: fresh Cin7 invoices, joined to RLS-visible catalog orders.
async function fetchInvoiceOrdersV38(from,to){
 const end=new Date(to+'T00:00:00Z');end.setUTCDate(end.getUTCDate()+1);
 const where="InvoiceDate>='"+from+"T00:00:00Z' AND InvoiceDate<'"+end.toISOString()+"'";
 const all=[],seen=new Set();
 for(let page=1;;page++){
  const data=await cin7Fetch(CIN7_BASE_URL+'/SalesOrders?rows=250&page='+page+'&where='+encodeURIComponent(where));
  const rows=normalizeCin7OrderList(data);if(!rows.length)break;
  const key=JSON.stringify(rows.map(x=>pickFirst(x,['Id','id','ID'])));if(seen.has(key))throw new Error('Cin7 repeated an invoice results page. No statement was exported.');seen.add(key);all.push(...rows);await sleep(1050);
 }
 return all;
}
app.post('/api/bbw-invoice-statement',async(req,res)=>{
 try{
  const user=await verifyCatalogUser(req);
  if(!['c.caslin@allamericanlightingsolutions.com','c.caslin@allamericanfacilities.com'].includes(user.email))await verifyAdmin(req);
  const from=String(req.body?.from||''),to=String(req.body?.to||'');
  if(!/^\d{4}-\d{2}-\d{2}$/.test(from)||!/^\d{4}-\d{2}-\d{2}$/.test(to)||!Number.isFinite(Date.parse(from))||!Number.isFinite(Date.parse(to))||from>to)return res.status(400).json({success:false,error:'Select a valid invoice date range.'});
  const token=getAuthToken(req);
  const visible=await fetchOperationsOrdersV25(token);
  const invoices=await fetchInvoiceOrdersV38(from,to);
  res.json({success:true,from,to,date_basis:'Cin7 invoice date (UTC)',checked_at:new Date().toISOString(),...makeStatement(invoices,visible,from,to)});
 }catch(error){res.status(500).json({success:false,error:error.message});}
});

const SALES_ORDER_CURSOR_OVERLAP_MS = 5 * 60 * 1000;
const INVENTORY_RECHECK_INTERVAL_MS = 30 * 60 * 1000;
const INVENTORY_RECHECK_BATCH_SIZE = 20;
let salesOrderSyncRunning = false;
let lastScheduledInventoryRecheckAt = 0;

async function saveSalesOrderCursor(token, syncKey, previousCursor, values) {
  if (previousCursor) {
    // A second instance may have completed a sync during a Render rollout.
    const path = `aals_integration_sync_state?sync_key=eq.${syncKey}&last_cursor=eq.${encodeURIComponent(previousCursor)}`;
    return supabaseRest(path, {
      method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify(values)
    }, token);
  }
  return supabaseRest('aals_integration_sync_state?on_conflict=sync_key', {
    method: 'POST',
    headers: { Prefer: 'resolution=ignore-duplicates,return=minimal' },
    body: JSON.stringify([{ sync_key: syncKey, ...values }])
  }, token);
}

app.post('/api/sync-cin7-orders-to-operations', async (req, res) => {
  let ownsSync = false;
  try {
    const adminUser = await verifyAdmin(req);
    const token = getAuthToken(req);
    if (Date.now() < cin7BlockedUntil) throw cin7RateLimitError();
    if (salesOrderSyncRunning) {
      return res.status(409).json({ success: false, error: 'A Cin7 Sales Order sync is already running.' });
    }
    salesOrderSyncRunning = ownsSync = true;

    const rows = req.body?.rows || req.query.rows || 250;

    // v23 date window:
    // Default: Start at 2026-06-01 and do NOT use a fixed end date.
    // This scopes both the initial import and subsequent incremental syncs.
    // Existing Operations records are preserved by ignore-duplicates below.
    // Optional override:
    // CIN7_SYNC_START_DATE=2026-06-01
    // Optional temporary cap only if explicitly needed:
    // CIN7_SYNC_END_DATE=YYYY-MM-DD
    const defaultStartV17 = new Date('2026-06-01T00:00:00');
    const requestedStart = req.body?.start_date || req.query.start_date;
    const requestedEnd = req.body?.end_date || req.query.end_date;
    const startDateV17 = parseCin7SyncDateV17(
      requestedStart || process.env.CIN7_SYNC_START_DATE,
      defaultStartV17
    );

    const explicitEndV23 = requestedEnd || process.env.CIN7_SYNC_END_DATE || null;
    const endDateV17 = explicitEndV23 ? parseCin7SyncDateV17(explicitEndV23, null) : null;

    // An explicit backfill is independent of the recurring sync's cursor.
    const backfill = Boolean(requestedStart || requestedEnd);
    const syncKey = `cin7_sales_orders_${startDateV17.getTime()}_${endDateV17?.getTime() ?? 'open'}`;
    const windowEnd = new Date(Math.floor(Date.now() / 1000) * 1000);
    const toCin7Date = date => date.toISOString().replace(/\.\d{3}Z$/, 'Z');
    let previousCursor = '';
    let where = '';
    if (!backfill) {
      const saved = await supabaseRest(`aals_integration_sync_state?sync_key=eq.${syncKey}&select=last_cursor`, {}, token);
      previousCursor = saved?.[0]?.last_cursor || '';
      const previousMs = previousCursor ? Date.parse(previousCursor) : 0;
      if (!Number.isFinite(previousMs) || previousMs > windowEnd.getTime()) {
        throw new Error('The saved Cin7 Sales Order cursor is invalid or in the future.');
      }
      const from = new Date(Math.max(startDateV17.getTime(), previousMs - SALES_ORDER_CURSOR_OVERLAP_MS));
      const lowerField = previousCursor ? 'modifieddate' : 'createddate';
      where = `${lowerField}>='${toCin7Date(from)}' AND modifieddate<'${toCin7Date(windowEnd)}'`;
    }
    const cin7OrdersAll = await fetchCin7SalesOrdersForImport({ rows, where });
    const cin7Orders = filterCin7OrdersByDateRangeV17(cin7OrdersAll, startDateV17, endDateV17);

    const voidOrdersV25 = cin7Orders.filter(cin7IsVoidOrderV25);
    const activeCin7OrdersV25 = cin7Orders.filter(order => !cin7IsVoidOrderV25(order));
    const inventoryDue = Date.now() - lastScheduledInventoryRecheckAt >= INVENTORY_RECHECK_INTERVAL_MS;
    const existingOperationsRowsV25 = cin7Orders.length || inventoryDue
      ? await fetchOperationsOrdersV25(token) : [];
    const cancelledFromVoidV25 = await reconcileVoidCin7OrdersV25(
      voidOrdersV25,
      existingOperationsRowsV25,
      token
    );

    // A Catalog-created request and its later Cin7 Sales Order share the same
    // business reference but not necessarily the same external ID. Compare the
    // normalized reference before inserting to prevent a second Operations row.
    let matchedExistingByReferenceV25 = 0;
    const newActiveCin7OrdersV25 = [];
    let linkedExistingV33 = 0, identityConflictsV33 = 0;
    for (const order of activeCin7OrdersV25) {
      const matches = operationsRowsMatchingCin7V25(existingOperationsRowsV25, order);
      if (!matches.length) { newActiveCin7OrdersV25.push(order); continue; }
      matchedExistingByReferenceV25 += 1;
      for (const row of matches) {
        const link = await linkExistingCin7OrderV33(row, order, token);
        linkedExistingV33 += link.updated;
        if (link.conflict) identityConflictsV33 += 1;
      }
    }

    const normalized = newActiveCin7OrdersV25
      .map(order => normalizeCin7SalesOrderForOperations(order, adminUser))
      .filter(order => order.external_id || order.external_number)
      .sort((a, b) => {
        const ad = new Date(a.created_at || 0).getTime() || 0;
        const bd = new Date(b.created_at || 0).getTime() || 0;
        if (bd !== ad) return bd - ad;
        const ar = String(a.cin7_reference || a.reference || '').match(/(\d+)/);
        const br = String(b.cin7_reference || b.reference || '').match(/(\d+)/);
        return (br ? parseInt(br[1], 10) : -1) - (ar ? parseInt(ar[1], 10) : -1);
      });

    await importedInventoryV37(normalized);

    // v16 IMPORTANT:
    // Use ignore-duplicates instead of merge-duplicates.
    // This makes Cin7 Sync import ONLY new Cin7 orders.
    // Existing Operations records are preserved so manual changes such as:
    // Approved status, notes, tracking, ETA/ETD, carrier, and internal follow-up
    // are not overwritten by the next Cin7 sync.
    const imported = normalized.length ? await supabaseRest(
      'orders?on_conflict=external_source,external_id',
      {
        method: 'POST',
        headers: {
          Prefer: 'resolution=ignore-duplicates,return=representation'
        },
        body: JSON.stringify(normalized)
      },
      token
    ) : [];

    const insertedRows = Array.isArray(imported) ? imported : [];
    if (!backfill) {
      const completedAt = new Date().toISOString();
      await saveSalesOrderCursor(token, syncKey, previousCursor, {
        last_cursor: windowEnd.toISOString(),
        last_started_at: windowEnd.toISOString(),
        last_completed_at: completedAt,
        last_status: 'success',
        last_message: 'Cin7 Sales Orders processed through the sync window.',
        last_count: insertedRows.length,
        updated_by_email: adminUser.email,
        updated_at: completedAt
      });
    }

    let inventoryRecheckedV37 = 0;
    if (inventoryDue && Date.now() >= cin7BlockedUntil) {
      lastScheduledInventoryRecheckAt = Date.now();
      inventoryRecheckedV37 = await reconcileApprovedInventoryV37(existingOperationsRowsV25, token, INVENTORY_RECHECK_BATCH_SIZE);
    }

    res.json({
      success: true,
      fetched: cin7Orders.length,
      fetched_before_date_filter: cin7OrdersAll.length,
      imported: insertedRows.length,
      inventory_rechecked: inventoryRecheckedV37,
      skipped_existing: Math.max(0, normalized.length - insertedRows.length) + matchedExistingByReferenceV25,
      matched_existing_by_reference: matchedExistingByReferenceV25,
        linked_existing: linkedExistingV33,
        identity_conflicts: identityConflictsV33,
      skipped_void: voidOrdersV25.length,
      cancelled_from_void: cancelledFromVoidV25,
      source: 'cin7_sales_orders',
      sync_mode: backfill ? 'manual_date_backfill' : 'incremental_modified_date',
      date_filter: {
        start_date: startDateV17.toISOString().slice(0, 10),
        end_date_exclusive: endDateV17 ? endDateV17.toISOString().slice(0, 10) : null,
        end_mode: endDateV17 ? 'explicit_end_date' : 'open_ended_from_2026_06_01_forward'
      },
      rows,
      message: normalized.length
        ? 'Cin7 Sync imported only new active references. Void orders were excluded and matching Operations records were cancelled.'
        : voidOrdersV25.length
          ? 'Void Cin7 orders were excluded from import and matching Operations records were cancelled.'
          : 'No new Cin7 sales orders found to import.',
      orders: insertedRows.map(o => ({
        id: o.id,
        order_number: o.order_number,
        external_id: o.external_id,
        cin7_order_id: o.cin7_order_id,
        cin7_order_number: o.cin7_order_number,
        cin7_reference: o.cin7_reference,
        reference: o.reference,
        status: o.status
      }))
    });
  } catch (err) {
    sendCin7SyncError(res, err);
  } finally {
    if (ownsSync) salesOrderSyncRunning = false;
  }
});




// ─── v40 Reliable, idempotent Catalog → Cin7 delivery ────────────────────────
// The Catalog can safely retry a request after a timeout or a lost response.
// Before creating anything, search Cin7 by the AALS business reference. When a
// match already exists, return and persist that link instead of creating a
// second Sales Order.
async function findCatalogOrderInCin7V40(reference) {
  const target = cleanText(reference, 120);
  if (!target) return null;
  const escaped = escapeCin7WhereValueV24(target);
  const fields = ['Ref', 'Reference', 'CustomerReference', 'CustomerOrderNo', 'Code', 'OrderNumber'];

  for (const field of fields) {
    try {
      const where = encodeURIComponent(`${field}='${escaped}'`);
      const data = await cin7Fetch(`${CIN7_BASE_URL}/SalesOrders?rows=20&page=1&where=${where}`);
      const exact = normalizeCin7OrderList(data).find(order => cin7OrderMatchesRefV24(order, target));
      if (exact) return exact;
    } catch (error) {
      console.warn(`Catalog idempotency lookup failed for ${field}:`, error.message);
    }
    await sleep(100);
  }
  return null;
}

function catalogCin7ResultV40(order, status = 'sent_to_cin7_from_catalog') {
  return {
    cin7_order_id: String(pickFirst(order, ['Id','ID','id','SalesOrderID','salesOrderId']) || ''),
    cin7_order_number: String(pickFirst(order, ['Code','code','OrderNumber','orderNumber','Number','number','Ref','ref','Reference','reference']) || ''),
    cin7_status: status,
    cin7Response: order
  };
}

async function persistCatalogCin7LinkV40(order, result, token) {
  const id = String(order?.id || '').trim();
  if (!/^[0-9a-f-]{36}$/i.test(id)) return;
  const authorization = SUPABASE_SERVICE_ROLE_KEY || token;
  await supabaseRest(`orders?id=eq.${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify({
      cin7_status: result.cin7_status || 'sent_to_cin7_from_catalog',
      cin7_order_id: String(result.cin7_order_id || ''),
      cin7_order_number: String(result.cin7_order_number || ''),
      cin7_sent_at: new Date().toISOString(),
      cin7_error: null,
      cin7_payload: result.payload || null,
      cin7_response: result.cin7Response || null,
      updated_at: new Date().toISOString()
    })
  }, authorization);
}

// ─── Send catalog-created order to Cin7 without requiring admin ──────────────
// This endpoint is called by the Catalog right after saving the order in Supabase.
// It verifies the logged-in Catalog user, then creates a Draft/New Sales Order in Cin7.
// Quotes and Special Product Requests should NOT use this endpoint.
app.post('/api/send-catalog-order-to-cin7', async (req, res) => {
  try {
    const catalogUser = await verifyCatalogUser(req);
    let { order } = req.body || {};

    if (!order) return res.status(400).json({ success: false, error: 'Missing order payload.' });
    const tapestryApproval = require('./tapestry-approval-guard');
    const savedApproval = await tapestryApproval.resolve(order,getAuthToken(req),supabaseRest);
    order = savedApproval.order;
    if (order.spr_active_request || (Array.isArray(order.items) && order.items.some(item => item.spr_request_id))) return res.status(400).json({ success:false,error:'This order is managed by its Catalog product request. Use Check linked order / synchronization there to avoid duplicates.' });
    if (order.quote_number && !order.order_number) {
      return res.status(400).json({ success: false, error: 'Only catalog orders can be sent to Cin7.' });
    }
    if (order.cin7_order_id) {
      return res.status(400).json({ success: false, error: 'This order already has a Cin7 order id.' });
    }

    const orderEmail = String(order.user_email || order.created_by_email || '').trim().toLowerCase();
    const tokenEmail = String(catalogUser.email || '').trim().toLowerCase();

    // Catalog users can send their own orders. Active AALS admins may recover a
    // failed order for another user from the Catalog admin panel.
    if (!savedApproval.teamOrder && orderEmail && tokenEmail && orderEmail !== tokenEmail) {
      try {
        await verifyAdmin(req);
      } catch (_) {
        return res.status(403).json({ success: false, error: 'You can only send your own catalog orders to Cin7.' });
      }
    }

    const orderForCin7 = {
      ...order,
      status: order.status || 'pending_approval',
      user_email: orderEmail || tokenEmail
    };

    const businessReference = cleanText(orderForCin7.order_number || orderForCin7.reference, 120);
    if (!businessReference) {
      return res.status(400).json({ success: false, error: 'The Catalog order is missing its AALS reference.' });
    }

    const preparedOrder = await tapestryRouting.prepare(orderForCin7,supabaseRest,getAuthToken(req),'orders',{cin7Fetch,CIN7_BASE_URL});
    const existingCin7Order = await findCatalogOrderInCin7V40(businessReference);
    if (existingCin7Order) {
      if(tapestryRouting.isTapestry(preparedOrder))tapestryRouting.assertCustomer(existingCin7Order,preparedOrder);
      const existingResult = {
        success: true,
        already_exists: true,
        duplicate_prevented: true,
        ...catalogCin7ResultV40(existingCin7Order, 'linked_to_existing_cin7_order')
      };
      await persistCatalogCin7LinkV40(orderForCin7, existingResult, getAuthToken(req));
      return res.json(existingResult);
    }

    // Tapestry routing and shared billing were verified before the duplicate lookup.
    if(tapestryRouting.isTapestry(preparedOrder) && preparedOrder.cin7_order_id)throw new Error('This Tapestry order is already linked to Cin7. Refresh Operations instead of sending it again.');
    const salesOrder = await catalogTeamPricing.apply(buildCin7SalesOrder(preparedOrder, catalogUser),{cin7Fetch,CIN7_BASE_URL});
    if(savedApproval.teamOrder)await tapestryApproval.claim(orderForCin7,getAuthToken(req),supabaseRest);
    const endpoint = `${CIN7_BASE_URL}/SalesOrders?loadboms=false`;

    const cin7Response = await cin7Fetch(endpoint, {
      method: 'POST',
      body: JSON.stringify([salesOrder])
    });

    const result = Array.isArray(cin7Response) ? cin7Response[0] : cin7Response;
    const success = result?.Success === true || result?.success === true || !!result?.Id || !!result?.id;

    if (!success) {
      return res.status(400).json({
        success: false,
        error: result?.Errors?.join('; ') || result?.errors?.join('; ') || result?.Message || result?.message || 'Cin7 rejected the sales order.',
        cin7Response,
        payload: salesOrder
      });
    }

    if(tapestryRouting.isTapestry(preparedOrder)){
      const newId=result.Id||result.id;
      if(!newId)throw new Error('Cin7 returned no order ID. Check the existing reference before retrying.');
      const verifiedLive=await cin7Fetch(CIN7_BASE_URL+'/SalesOrders/'+encodeURIComponent(newId));
      tapestryRouting.assertCustomer(Array.isArray(verifiedLive)?verifiedLive[0]:(verifiedLive?.SalesOrder||verifiedLive?.salesOrder||verifiedLive),preparedOrder);
    }
    const createdResult = {
      success: true,
      cin7_order_id: result.Id || result.id,
      cin7_order_number: result.Code || result.code || result.Reference || result.reference || result.Ref || result.ref || '',
      cin7_status: 'sent_to_cin7_from_catalog',
      cin7Response,
      payload: salesOrder
    };
    await persistCatalogCin7LinkV40(orderForCin7, createdResult, getAuthToken(req));
    res.json(createdResult);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});


// ─── Send approved catalog order to Cin7 as Draft/New Sales Order ─────────────

app.post('/api/send-order-to-cin7', async (req, res) => {
  try {
    const adminUser = await verifyAdmin(req);
    let { order } = req.body;

    if (!order) return res.status(400).json({ success: false, error: 'Missing order payload.' });
    if (order.spr_active_request || (Array.isArray(order.items) && order.items.some(item => item.spr_request_id))) return res.status(400).json({ success:false,error:'This order is managed by its Catalog product request. Use Check linked order / synchronization there to avoid duplicates.' });
    if (String(order.status || '').toLowerCase() !== 'approved') {
      return res.status(400).json({ success: false, error: 'Only approved orders can be sent to Cin7.' });
    }
    if (order.cin7_order_id) {
      return res.status(400).json({ success: false, error: 'This order already has a Cin7 order id.' });
    }

    const approvalGuard=require('./tapestry-approval-guard');
    const savedApproval=await approvalGuard.resolve(order,getAuthToken(req),supabaseRest);
    order=savedApproval.order;
    const preparedOrder=await tapestryRouting.prepare(order,supabaseRest,getAuthToken(req),'orders',{cin7Fetch,CIN7_BASE_URL});
    const salesOrder = await catalogTeamPricing.apply(buildCin7SalesOrder(preparedOrder, adminUser),{cin7Fetch,CIN7_BASE_URL});
    if(savedApproval.teamOrder)await approvalGuard.claim(order,getAuthToken(req),supabaseRest);
    const endpoint = `${CIN7_BASE_URL}/SalesOrders?loadboms=false`;

    const cin7Response = await cin7Fetch(endpoint, {
      method: 'POST',
      body: JSON.stringify([salesOrder])
    });

    const result = Array.isArray(cin7Response) ? cin7Response[0] : cin7Response;
    const success = result?.Success === true || result?.success === true || !!result?.Id || !!result?.id;

    if (!success) {
      return res.status(400).json({
        success: false,
        error: result?.Errors?.join('; ') || result?.errors?.join('; ') || result?.Message || result?.message || 'Cin7 rejected the sales order.',
        cin7Response,
        payload: salesOrder
      });
    }

    res.json({
      success: true,
      cin7_order_id: result.Id || result.id,
      cin7_order_number: result.Code || result.code || result.Reference || result.reference || '',
      cin7_status: 'sent_to_cin7_draft',
      cin7Response,
      payload: salesOrder
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});


// ─── Catalog confirmation emails: orders, quotes, special product requests ────

async function verifyCatalogUser(req) {
  const authHeader = req.headers.authorization || '';
  const token = authHeader.replace(/^Bearer\s+/i, '').trim();

  if (!token) {
    throw new Error('Missing Authorization token.');
  }

  if (!SUPABASE_URL || !SUPABASE_ANON_KEY) {
    throw new Error('Missing Supabase environment variables.');
  }

  const userRes = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
    headers: {
      apikey: SUPABASE_ANON_KEY,
      Authorization: `Bearer ${token}`
    }
  });

  const user = await userRes.json().catch(() => null);
  if (!userRes.ok || !user?.email) {
    throw new Error('Could not verify Supabase user.');
  }

  return { ...user, email: String(user.email || '').toLowerCase() };
}

function safeEmailHtml(value, max = 500) {
  return cleanText(value, max)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function catalogRecordNumberV18(record, type) {
  return cleanText(
    record?.order_number ||
    record?.quote_number ||
    record?.number ||
    (String(type).toLowerCase().includes('quote') ? `AALS-Q-${Date.now()}` : `AALS-${Date.now()}`),
    80
  );
}

function catalogConfirmationHtmlV18(record, type, userEmail) {
  const normalizedType = String(type || '').toLowerCase();
  const isQuote = normalizedType.includes('quote');
  const isSpecial = !!(record?.items || []).find(item => item?.special_quote) || /special product request/i.test(String(record?.notes || ''));
  const title = isSpecial ? 'AALS Special Product Request Confirmation' : (isQuote ? 'AALS Quote Request Confirmation' : 'AALS Order Request Confirmation');
  const numberLabel = isSpecial || isQuote ? 'Quote Number' : 'Order Number';
  const number = catalogRecordNumberV18(record, type);
  const orderStatus = String(record?.status || '').trim().toLowerCase();
  const confirmationStatus = isSpecial || isQuote ? 'Pending Approval / Review'
    : orderStatus === 'ready_to_pick' ? 'Ready to Pick'
    : orderStatus === 'waiting_materials' ? 'Waiting for Materials'
    : 'Pending Review';

  const itemsRows = (record.items || []).map(item => `
    <tr>
      <td style="padding:8px;border-bottom:1px solid #e2e8f0;">${safeEmailHtml(item.store || '')}${item.store_num ? ' #' + safeEmailHtml(item.store_num) : ''}</td>
      <td style="padding:8px;border-bottom:1px solid #e2e8f0;">${safeEmailHtml(item.part || item.cin7_code || '')}</td>
      <td style="padding:8px;border-bottom:1px solid #e2e8f0;">${safeEmailHtml(item.description || '', 180)}</td>
      <td style="padding:8px;border-bottom:1px solid #e2e8f0;text-align:center;">${safeEmailHtml(item.order_qty || 0)}</td>
    </tr>
  `).join('');

  const intro = isSpecial
    ? 'Your special product request has been received and will be reviewed by AALS.'
    : isQuote
      ? 'Your quote request has been received and will be reviewed by AALS.'
      : 'Your catalog order has been received by AALS. You can follow its fulfillment status in the Operations portal.';

  return `
    <div style="font-family:Segoe UI,Arial,sans-serif;color:#0B1F3A;line-height:1.45;">
      <div style="border-bottom:4px solid #c8102e;padding-bottom:12px;margin-bottom:18px;">
        <h2 style="margin:0;color:#0B1F3A;">${title}</h2>
        <p style="margin:6px 0 0;color:#64748b;">${intro}</p>
      </div>

      <p><b>${numberLabel}:</b> ${safeEmailHtml(number)}</p>
      <p><b>Status:</b> ${confirmationStatus}</p>
      <p><b>Requested by:</b> ${safeEmailHtml(userEmail || record.user_email || '')}</p>

      <table cellspacing="0" cellpadding="0" style="border-collapse:collapse;width:100%;margin-top:14px;border:1px solid #e2e8f0;">
        <thead>
          <tr style="background:#0B1F3A;color:#ffffff;">
            <th style="padding:9px;text-align:left;">Store</th>
            <th style="padding:9px;text-align:left;">Part #</th>
            <th style="padding:9px;text-align:left;">Description</th>
            <th style="padding:9px;text-align:center;">Qty</th>
          </tr>
        </thead>
        <tbody>${itemsRows || '<tr><td colspan="4" style="padding:10px;">No items listed.</td></tr>'}</tbody>
      </table>

      ${record.notes ? `<div style="margin-top:14px;padding:12px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;"><b>Notes:</b><br>${safeEmailHtml(record.notes, 1500)}</div>` : ''}

      <p style="margin-top:18px;color:#475569;">
        Final pricing, tax, shipping, availability, approval, ETA and tracking will be managed by AALS through the Operations platform and Cin7.
      </p>

      <p style="font-size:12px;color:#64748b;margin-top:18px;">
        This is an automatic confirmation that your request was submitted through the AALS Catalog.
      </p>
    </div>
  `;
}

async function sendResendEmailV18({ fromEmail, to, subject, html }) {
  // v19: Prefer Gmail SMTP when SMTP_USER and SMTP_PASS are configured.
  // This avoids Resend testing-mode recipient restrictions.
  if (process.env.SMTP_USER && process.env.SMTP_PASS) {
    return await sendGmailSmtpEmailV19({ fromEmail, to, subject, html });
  }

  const RESEND_KEY = process.env.RESEND_KEY;
  if (!RESEND_KEY) throw new Error('No email provider configured. Add SMTP_USER/SMTP_PASS for Gmail SMTP or RESEND_KEY for Resend.');

  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${RESEND_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from: `AALS Catalog <${fromEmail}>`,
      to,
      subject,
      html
    })
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.id) {
    throw new Error(data.message || data.error || 'Resend failed to send email.');
  }
  return data;
}

// ─── v27 Vendor emails for public Special Product Request updates ────────────

const recentSpecialRequestEmailsV27 = new Map();

function normalizeItemsV27(value) {
  if (Array.isArray(value)) return value;
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : [];
    } catch (_) {
      return [];
    }
  }
  return [];
}

function specialRequestReferenceV27(record) {
  return cleanText(
    record?.quote_number ||
    record?.special_quote_number ||
    record?.reference ||
    record?.number ||
    record?.id ||
    'Special Product Request',
    100
  );
}

function isSpecialProductRequestV27(record) {
  const reference = specialRequestReferenceV27(record);
  const items = normalizeItemsV27(record?.items);
  return /^AALS-Q-/i.test(reference)
    || items.some(item => item?.special_quote === true || /special.product.request/i.test(String(item?.part || item?.description || '')))
    || /special.product.request/i.test(String(record?.notes || record?.description || ''));
}

function requesterEmailV27(record) {
  return String(
    record?.user_email ||
    record?.created_by_email ||
    record?.requested_by_email ||
    record?.customer_email ||
    record?.email ||
    ''
  ).trim().toLowerCase();
}

function specialRequestUpdateHtmlV27({ record, eventType, note, fileName, actorEmail }) {
  const reference = specialRequestReferenceV27(record);
  const operationsUrl = new URL('https://aalsoperations.com/portal');
  operationsUrl.searchParams.set('request_id', String(record.id));
  operationsUrl.searchParams.set('request_ref', reference);
  const isPdf = eventType === 'pdf';
  return `
    <div style="font-family:Segoe UI,Arial,sans-serif;color:#0B1F3A;line-height:1.5;max-width:680px;margin:auto;">
      <div style="border-bottom:4px solid #c8102e;padding-bottom:12px;margin-bottom:18px;">
        <h2 style="margin:0;color:#0B1F3A;">${isPdf ? 'A new document is available' : 'Your Special Product Request has an update'}</h2>
        <p style="margin:6px 0 0;color:#64748b;">Special Product Request ${safeEmailHtml(reference)}</p>
      </div>
      <p>Hello,</p>
      <p>AALS has added ${isPdf ? 'a document' : 'a response'} to your Special Product Request.</p>
      <p>Please open the request in the AALS Operations Portal to review the response${isPdf ? ' and securely download the document' : ''}, check its status, and continue the conversation.</p>
      <p style="margin:22px 0;"><a href="${safeEmailHtml(operationsUrl.href, 1000)}" style="display:inline-block;background:#0B1F3A;color:#fff;text-decoration:none;font-weight:700;padding:12px 18px;border-radius:9px;">View Request in Operations</a></p>
      <p style="color:#475569;">Sign in with the account associated with this request. The catalog keeps your submission history for reference; responses and follow-up are handled in Operations.</p>
      <p style="font-size:12px;color:#64748b;margin-top:22px;">This is an automated notification. Please do not reply to this email. For assistance, use the Operations Portal or contact Chris at <a href="mailto:c.caslin@allamericanlightingsolutions.com">c.caslin@allamericanlightingsolutions.com</a>.</p>
    </div>
  `;
}

async function quoteRecordForUpdateV27(entryId, token) {
  const encoded = encodeURIComponent(String(entryId || '').trim());
  if (!encoded) return null;
  let rows = await supabaseRest(`quotes?select=*&id=eq.${encoded}&limit=1`, {}, token);
  if (Array.isArray(rows) && rows[0]) return rows[0];
  rows = await supabaseRest(`quotes?select=*&quote_number=eq.${encoded}&limit=1`, {}, token);
  return Array.isArray(rows) ? rows[0] || null : null;
}

app.post('/api/send-special-request-update-email', async (req, res) => {
  try {
    const adminUser = await verifyAdmin(req);
    const token = getAuthToken(req);
    const eventType = String(req.body?.event_type || '').trim().toLowerCase();
    const entryId = String(req.body?.entry_id || '').trim();
    const eventId = cleanText(req.body?.event_id || '', 250);

    if (!['note', 'pdf'].includes(eventType)) {
      return res.status(400).json({ success: false, error: 'event_type must be note or pdf.' });
    }
    if (!entryId) return res.status(400).json({ success: false, error: 'Missing Special Product Request id.' });

    const record = await quoteRecordForUpdateV27(entryId, token);
    if (!record) return res.status(404).json({ success: false, error: 'Special Product Request not found.' });
    if (!isSpecialProductRequestV27(record)) {
      return res.status(400).json({ success: false, error: 'Email updates are limited to Special Product Requests.' });
    }

    const recipient = requesterEmailV27(record);
    if (!isValidEmail(recipient)) {
      return res.status(400).json({ success: false, error: 'The requester email is missing or invalid.' });
    }

    // A repeated browser request for the same saved note/document must not send twice.
    const dedupeKey = `${eventType}:${eventId || entryId + ':' + cleanText(req.body?.note || req.body?.file_name || '', 200)}`;
    const now = Date.now();
    for (const [key, timestamp] of recentSpecialRequestEmailsV27) {
      if (now - timestamp > 24 * 60 * 60 * 1000) recentSpecialRequestEmailsV27.delete(key);
    }
    if (recentSpecialRequestEmailsV27.has(dedupeKey)) {
      return res.json({ success: true, duplicate: true, recipient, reference: specialRequestReferenceV27(record) });
    }

    const reference = specialRequestReferenceV27(record);
    const fromEmail = process.env.FROM_EMAIL || 'onboarding@resend.dev';
    const result = await sendResendEmailV18({
      fromEmail,
      to: [recipient],
      subject: `AALS Update Available - Special Request ${reference}`,
      html: specialRequestUpdateHtmlV27({
        record,
        eventType,
        note: cleanText(req.body?.note || '', 1800),
        fileName: cleanText(req.body?.file_name || '', 200),
        actorEmail: adminUser.email
      })
    });

    recentSpecialRequestEmailsV27.set(dedupeKey, now);
    res.json({ success: true, email_id: result.id, recipient, reference, event_type: eventType });
  } catch (err) {
    console.error('Special Product Request update email error:', err);
    const message = err.message || String(err);
    const status = /Only AALS admins|verify Supabase user|Authorization token/i.test(message) ? 403 : 500;
    res.status(status).json({ success: false, error: message });
  }
});

app.post('/api/send-catalog-confirmation-email', async (req, res) => {
  try {
    const verifiedUser = await verifyCatalogUser(req);
    const { record, type } = req.body || {};

    if (!record) return res.status(400).json({ success: false, error: 'Missing record.' });

    const recordUserEmail = String(record.user_email || '').trim().toLowerCase();
    const userEmail = recordUserEmail || verifiedUser.email;

    if (!isValidEmail(userEmail)) {
      return res.status(400).json({ success: false, error: 'Missing valid recipient email.' });
    }

    const fromEmail = process.env.FROM_EMAIL || 'onboarding@resend.dev';
    const adminEmail = process.env.ADMIN_EMAIL || 'orders2@aalsusa.com';
    const extraAdmins = String(tapestryRouting.isTapestry(record) ? (process.env.TAPESTRY_CONFIRMATION_CC || '') : (process.env.CATALOG_CONFIRMATION_CC || ''))
      .split(',')
      .map(e => e.trim())
      .filter(Boolean)
      .filter(isValidEmail);

    const number = catalogRecordNumberV18(record, type);
    const normalizedType = String(type || '').toLowerCase();
    const isQuote = normalizedType.includes('quote');
    const isSpecial = !!(record?.items || []).find(item => item?.special_quote) || /special product request/i.test(String(record?.notes || ''));

    const label = isSpecial ? 'Special Product Request' : (isQuote ? 'Quote Request' : 'Order Request');
    const htmlBody = catalogConfirmationHtmlV18(record, type, userEmail);

    const customerResult = await sendResendEmailV18({
      fromEmail,
      to: [userEmail],
      subject: `${label} Confirmation - ${number}`,
      html: htmlBody
    });

    const adminRecipients = [tapestryRouting.isTapestry(record)?process.env.TAPESTRY_TEAM_EMAIL:adminEmail, ...extraAdmins].filter(Boolean).filter(isValidEmail);
    let adminResult = null;
    if (adminRecipients.length) {
      adminResult = await sendResendEmailV18({
        fromEmail,
        to: adminRecipients,
        subject: `New ${label} - ${number} from ${userEmail}`,
        html: htmlBody
      });
    }

    res.json({
      success: true,
      customer_email_id: customerResult.id,
      admin_email_id: adminResult?.id || null,
      number,
      type: label
    });
  } catch (err) {
    console.error('Catalog confirmation email error:', err);
    res.status(500).json({ success: false, error: err.message || String(err) });
  }
});

// Backward-compatible alias for older Catalog versions.
app.post('/api/send-order-email', async (req, res) => {
  try {
    const verifiedUser = await verifyCatalogUser(req);
    const record = req.body?.record || req.body?.order;
    if (!record) return res.status(400).json({ success: false, error: 'Missing order.' });

    const userEmail = String(record.user_email || req.body?.userEmail || verifiedUser.email || '').trim().toLowerCase();
    record.user_email = record.user_email || userEmail;

    const fromEmail = process.env.FROM_EMAIL || 'onboarding@resend.dev';
    const adminEmail = process.env.ADMIN_EMAIL || 'orders2@aalsusa.com';
    const number = catalogRecordNumberV18(record, 'order');
    const htmlBody = catalogConfirmationHtmlV18(record, 'order', userEmail);

    const customerResult = await sendResendEmailV18({
      fromEmail,
      to: [userEmail],
      subject: `Order Request Confirmation - ${number}`,
      html: htmlBody
    });

    if (isValidEmail(adminEmail)) {
      await sendResendEmailV18({
        fromEmail,
        to: [adminEmail],
        subject: `New Order Request - ${number} from ${userEmail}`,
        html: htmlBody
      });
    }

    res.json({ success: true, id: customerResult.id, number });
  } catch (err) {
    console.error('Order email alias error:', err);
    res.status(500).json({ success: false, error: err.message || String(err) });
  }
});

// ─── v28 Cin7 Purchase Orders → Operations (read-only) ─────────────────────
// This integration only reads PurchaseOrders from Cin7. It never creates,
// updates, receives, voids, or deletes a Cin7 purchase order.

function normalizeCin7PurchaseOrderListV28(data) {
  if (Array.isArray(data)) return data;
  return data?.PurchaseOrderList
    || data?.PurchaseOrders
    || data?.Orders
    || data?.OrderList
    || data?.Data
    || data?.data
    || [];
}

function cin7PoDateV28(value) {
  if (!value) return '';
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString().slice(0, 10) : cleanText(value, 40);
}

function cin7PoTimestampV28(value) {
  if (!value) return '';
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : '';
}

function cin7PoBusinessDateV30(order) {
  // An old PO modified in 2026 is still an old PO. Use its order date,
  // falling back to creation date only when no order date was supplied.
  return cin7PoDateV28(pickFirst(order, ['OrderDate', 'orderDate', 'CreatedDate', 'createdDate']));
}

function isCin7PoFrom2026V30(order) {
  const date = cin7PoBusinessDateV30(order);
  return /^2026-\d{2}-\d{2}$/.test(date) && Number.isFinite(Date.parse(date)) && new Date(date).toISOString().slice(0, 10) === date;
}

function normalizeCin7PoStatusV28(order) {
  const raw = cleanText(pickFirst(order, ['Status', 'status', 'Stage', 'stage']), 80);
  const value = raw.toLowerCase();
  if (pickFirst(order, ['FullyReceivedDate', 'fullyReceivedDate']) || /received|deliver|complete|closed/.test(value)) return 'Delivered';
  if (/cancel|void/.test(value)) return 'Cancelled';
  if (/hold/.test(value)) return 'On Hold';
  if (/draft|await|pending/.test(value)) return 'Awaiting PO';
  if (/open|approved|issue|order|partial|receive/.test(value)) return 'Ordered';
  return raw || 'PO Issued';
}

function normalizeCin7PurchaseOrderForOperationsV28(order, adminUser = {}) {
  const id = cleanText(pickFirst(order, ['Id', 'ID', 'id', 'PurchaseOrderId', 'purchaseOrderId']), 120);
  const reference = cleanText(pickFirst(order, ['Reference', 'reference', 'Ref', 'ref', 'PurchaseOrderNumber', 'purchaseOrderNumber']), 180);
  const customerOrderNo = cleanText(pickFirst(order, ['CustomerOrderNo', 'customerOrderNo', 'CustomerPONumber', 'customerPONumber']), 500);
  const modifiedAt = cin7PoTimestampV28(pickFirst(order, ['ModifiedDate', 'modifiedDate', 'UpdatedDate', 'updatedDate']))
    || cin7PoTimestampV28(pickFirst(order, ['CreatedDate', 'createdDate']));
  const rawLines = order.LineItems || order.lineItems || order.Items || order.items || order.OrderLines || order.orderLines || [];
  const lines = (Array.isArray(rawLines) ? rawLines : []).map((line, index) => ({
    id: cleanText(pickFirst(line, ['Id', 'ID', 'id', 'LineId', 'lineId']) || String(index + 1), 120),
    code: cleanText(pickFirst(line, ['Code', 'code', 'ProductCode', 'productCode', 'SKU', 'Sku', 'sku', 'ItemCode', 'itemCode']), 160),
    name: cleanText(pickFirst(line, ['Name', 'name', 'ProductName', 'productName', 'Description', 'description']), 500),
    quantity: Number(pickFirst(line, ['Qty', 'qty', 'Quantity', 'quantity', 'OrderedQty', 'orderedQty']) || 0) || 0
  }));
  const sku = [...new Set(lines.map(line => line.code).filter(Boolean))].join(' | ');
  const products = lines.map(line => [line.code, line.name].filter(Boolean).join(' · ')).filter(Boolean).join('\n');
  const quantity = lines.map(line => line.quantity ? `${line.code || line.name || 'Item'}: ${line.quantity}` : '').filter(Boolean).join(' | ');
  const tracking = cleanText(pickFirst(order, ['TrackingCode', 'trackingCode', 'TrackingNumber', 'trackingNumber', 'ConsignmentNumber', 'consignmentNumber']), 1000);
  const company = pickFirst(order, ['Company', 'company', 'Supplier', 'supplier', 'SupplierName', 'supplierName']);
  const vendor = cleanText(typeof company === 'object' ? pickFirst(company, ['Name', 'name', 'Company', 'company']) : company, 250);
  const poId = id || reference;
  if (!poId) return null;
  return {
    source_key: `cin7_purchase_order:${poId}`,
    source_sheet: 'Cin7 Purchase Orders',
    source_system: 'cin7',
    sync_read_only: true,
    cin7_po_id: id || null,
    cin7_reference: reference,
    cin7_customer_order_no: customerOrderNo,
    cin7_modified_at: modifiedAt || null,
    cin7_payload: order,
    request_date: cin7PoBusinessDateV30(order),
    status: normalizeCin7PoStatusV28(order),
    date_ordered: cin7PoBusinessDateV30(order),
    supplier_invoice: cleanText(pickFirst(order, ['SupplierInvoiceReference', 'supplierInvoiceReference', 'SupplierInvoiceNo', 'supplierInvoiceNo']), 250),
    work_order: customerOrderNo,
    po_number: reference || id,
    operations_reference: customerOrderNo,
    sku,
    quantity,
    vendor,
    product_description: products,
    tracking_number: tracking,
    etd: cin7PoDateV28(pickFirst(order, ['EstimatedDeliveryDate', 'estimatedDeliveryDate', 'DispatchDate', 'dispatchDate'])),
    eta: cin7PoDateV28(pickFirst(order, ['EstimatedArrivalDate', 'estimatedArrivalDate', 'ExpectedDeliveryDate', 'expectedDeliveryDate'])),
    order_number: reference,
    updated_by_email: cleanText(adminUser.email || '', 250)
  };
}

async function fetchCin7PurchaseOrdersV28({ startDate, rows = 250, maxPages = 80 } = {}) {
  const safeRows = Math.min(Math.max(parseInt(rows, 10) || 250, 1), 250);
  const safePages = Math.min(Math.max(parseInt(maxPages, 10) || 80, 1), 80);
  const modes = [
    { name: 'modified-date-filter', suffix: startDate ? `&where=${encodeURIComponent(`ModifiedDate>='${startDate}'`)}` : '' },
    { name: 'unfiltered-fallback', suffix: '' }
  ];
  let firstError = null;
  for (const mode of modes) {
    const all = [];
    try {
      for (let page = 1; page <= safePages; page += 1) {
        const url = `${CIN7_BASE_URL}/PurchaseOrders?rows=${safeRows}&page=${page}${mode.suffix}`;
        const data = await cin7Fetch(url, { method: 'GET' });
        const items = normalizeCin7PurchaseOrderListV28(data);
        if (!items.length) break;
        all.push(...items);
        if (items.length < safeRows) break;
        await sleep(350);
      }
      const startMs = startDate ? new Date(startDate).getTime() : NaN;
      const filtered = Number.isFinite(startMs)
        ? all.filter(order => {
            const value = pickFirst(order, ['ModifiedDate', 'modifiedDate', 'UpdatedDate', 'updatedDate', 'CreatedDate', 'createdDate']);
            const time = new Date(value || 0).getTime();
            return Number.isFinite(time) && time >= startMs;
          })
        : all;
      return { orders: filtered, query_mode: mode.name, fetched_before_filter: all.length };
    } catch (error) {
      if (!firstError) firstError = error;
      if (mode.name === 'unfiltered-fallback') {
        throw new Error(`Cin7 PurchaseOrders could not be read. Filtered request: ${firstError?.message || firstError}. Fallback request: ${error?.message || error}`);
      }
      console.warn('Cin7 PO filtered request failed; retrying without the ModifiedDate filter:', error.message || error);
    }
  }
  throw firstError || new Error('Cin7 PurchaseOrders returned no usable response.');
}

async function readPoSyncStateV28(token) {
  try {
    const rows = await supabaseRest('aals_integration_sync_state?sync_key=eq.cin7_purchase_orders&select=*', { method: 'GET' }, token);
    return Array.isArray(rows) ? rows[0] || null : null;
  } catch (error) {
    if (/aals_integration_sync_state|42P01|PGRST205/i.test(String(error.message || error))) return null;
    throw error;
  }
}

async function writePoSyncStateV28(token, values) {
  return supabaseRest('aals_integration_sync_state?on_conflict=sync_key', {
    method: 'POST',
    headers: { Prefer: 'resolution=merge-duplicates,return=representation' },
    body: JSON.stringify([{ sync_key: 'cin7_purchase_orders', ...values }])
  }, token);
}

async function upsertCin7PurchaseOrdersV28(rows, token) {
  let saved = 0;
  for (let index = 0; index < rows.length; index += 50) {
    const batch = rows.slice(index, index + 50);
    const result = await supabaseRest('po_information?on_conflict=source_key', {
      method: 'POST',
      headers: { Prefer: 'resolution=merge-duplicates,return=representation' },
      body: JSON.stringify(batch)
    }, token);
    saved += Array.isArray(result) ? result.length : 0;
  }
  return saved;
}

app.get('/api/cin7-purchase-orders-sync-status', async (req, res) => {
  try {
    await verifyAdmin(req);
    const state = await readPoSyncStateV28(getAuthToken(req));
    res.json({ success: true, read_only: true, integration_version: 'v30', state });
  } catch (err) {
    res.status(403).json({ success: false, read_only: true, integration_version: 'v30', error: err.message });
  }
});

app.post('/api/sync-cin7-purchase-orders-to-operations', async (req, res) => {
  try {
    const adminUser = await verifyAdmin(req);
    const token = getAuthToken(req);
    const state = await readPoSyncStateV28(token);
    const full = String(req.body?.full || req.query.full || '').toLowerCase() === 'true';
    const fallbackStart = process.env.CIN7_PO_SYNC_START_DATE || '2026-01-01T00:00:00.000Z';
    const previous = full ? fallbackStart : (state?.last_cursor || fallbackStart);
    const cursorDate = new Date(previous);
    if (Number.isFinite(cursorDate.getTime())) cursorDate.setUTCMinutes(cursorDate.getUTCMinutes() - 5);
    const startDate = Number.isFinite(cursorDate.getTime()) ? cursorDate.toISOString() : fallbackStart;
    const fetchResult = await fetchCin7PurchaseOrdersV28({
      startDate,
      rows: req.body?.rows || req.query.rows || 250,
      maxPages: req.body?.max_pages || req.query.max_pages || 80
    });
    const fetched = fetchResult.orders;
    const eligible = fetched.filter(isCin7PoFrom2026V30);
    const normalized = eligible.map(order => normalizeCin7PurchaseOrderForOperationsV28(order, adminUser)).filter(Boolean);
    const saved = await upsertCin7PurchaseOrdersV28(normalized, token);
    const latest = normalized.map(row => row.cin7_modified_at).filter(Boolean).sort().pop() || new Date().toISOString();
    await writePoSyncStateV28(token, {
      last_cursor: latest,
      last_started_at: new Date().toISOString(),
      last_completed_at: new Date().toISOString(),
      last_status: 'success',
      last_message: `Fetched ${fetched.length}; 2026 POs ${eligible.length}; saved ${saved}; mode ${fetchResult.query_mode}.`,
      last_count: saved,
      updated_by_email: adminUser.email || ''
    });
    res.json({ success: true, read_only: true, integration_version: 'v30', query_mode: fetchResult.query_mode, fetched: fetched.length, eligible_2026: eligible.length, saved, start_date: startDate, cursor: latest });
  } catch (err) {
    console.error('Cin7 PO synchronization failed:', err);
    res.status(500).json({ success: false, read_only: true, integration_version: 'v30', error: err.message, stage: 'read-or-save-purchase-orders' });
  }
});


app.get('/', (req, res) => {
  res.json({ status: 'AALS Cin7 Proxy v41 running ✅', timestamp: new Date().toISOString() });
});



// Read-only comparison: business numbers and internal IDs remain separate.
function cin7AuditMatchV34(order, number) {
  const target=normalizeRefLooseV24(number);
  const business=[cin7RefValueV14(order),pickFirst(order,['Code','code','OrderNumber','orderNumber','Number','number','SalesOrderNumber','salesOrderNumber'])].map(normalizeRefLooseV24);
  const id=String(pickFirst(order,['Id','ID','id','SalesOrderID','salesOrderId'])||'').trim();
  return { business_match: business.includes(target), internal_id_match: id===String(number).trim() };
}
function auditOrderSummaryV34(order) {
  return {cin7_id:String(pickFirst(order,['Id','ID','id','SalesOrderID','salesOrderId'])||''),
    order_number:pickFirst(order,['Code','code','OrderNumber','orderNumber','Number','number','SalesOrderNumber','salesOrderNumber'])||'',
    reference:cin7RefValueV14(order),created:pickFirst(order,['CreatedDate','createdDate','CreatedAt','createdAt','Date','date','OrderDate','orderDate'])||'',
    status:cin7DocumentStatusV25(order),stage:cin7StageV25(order)};
}
app.post('/api/audit-cin7-order-numbers',async(req,res)=>{
  try {
    await verifyAdmin(req);
    const token=getAuthToken(req);
    const numbers=[...new Set((Array.isArray(req.body?.numbers)?req.body.numbers:[]).map(x=>cleanText(x,120)).filter(Boolean))];
    if(!numbers.length||numbers.length>10)return res.status(400).json({success:false,error:'Enter 1 to 10 order numbers.'});
    const orders=await fetchCin7SalesOrdersForImport({rows:250});
    const existing=await fetchOperationsOrdersV25(token);
    const start=parseCin7SyncDateV17(process.env.CIN7_SYNC_START_DATE,new Date('2026-06-01T00:00:00'));
    const results=numbers.map(number=>({number,matches:orders.map(order=>({order,match:cin7AuditMatchV34(order,number)}))
      .filter(x=>x.match.business_match||x.match.internal_id_match).map(({order,match})=>{
        const date=cin7OrderDateForSyncV17(order);
        return {...auditOrderSummaryV34(order),...match,within_start_date:!!date&&date>=start,
          operations_matches:operationsRowsMatchingCin7V25(existing,order).map(row=>({
            reference:row.reference||row.order_number||'',cin7_order_id:row.cin7_order_id||'',cin7_order_number:row.cin7_order_number||'',status:row.status||'',
            identity_conflict:cin7IdentityPatchV33(row,order).conflict}))};
      })}));
    res.json({success:true,read_only:true,start_date:start.toISOString().slice(0,10),fetched:orders.length,results});
  }catch(error){res.status(500).json({success:false,error:error.message});}
});

// v41: Live Drawer Slides work-order feed for Operations Purchasing & Inventory.
// Cin7 remains the source of truth. Portal edits are stored separately in Supabase.
const DRAWER_SLIDE_CODES_V41 = new Set([
  'KA04932-012-02500','4932','KA04932-014-02500','8810B 14','FR5609',
  'D80616E-ZP-W','KA04932-016-02500','8810B 16','5005','KA04932-018-02500',
  '4620-20','KA04932-022-02500','5507','FR5210.SMT','KA4620-24-2500',
  'KA04932-024-02500','KA04620-024-02500','USF-NJ81A02-26','K716S3Y3'
].map(value => value.toUpperCase()));

function drawerSlideWorkOrderV41(order) {
  const direct = cleanText(pickFirst(order, [
    'WorkOrder','workOrder','WorkOrderNumber','workOrderNumber','CustomerPO','customerPO',
    'CustomerPONumber','customerPONumber','PONumber','poNumber','PO','CustomerReference',
    'customerReference','Reference','reference','Ref','ref'
  ]), 120);
  if (direct) return direct;
  const notes = String(pickFirst(order, ['InternalComments','internalComments','Notes','notes','Comments','comments']) || '');
  const match = notes.match(/(?:work\s*order|wo)\s*[:#-]?\s*([A-Z0-9-]+)/i);
  return match ? cleanText(match[1], 120) : '';
}

function drawerSlideLineV41(line) {
  const raw = line?.cin7_line_payload || {};
  const rawItemCode = cleanText(line?.cin7_code || line?.part, 100);
  const itemCode = /^CIN7-LINE-/i.test(rawItemCode) ? '' : rawItemCode;
  const description = cleanText(line?.description, 500);
  const normalizedCode = itemCode.toUpperCase();
  if (!DRAWER_SLIDE_CODES_V41.has(normalizedCode) && !/drawer\s*slide/i.test(description)) return null;
  const ordered = Number(pickFirst(raw, ['Qty','qty','Quantity','quantity','OrderedQty','orderedQty']) ?? line?.order_qty ?? 0) || 0;
  const shipped = Number(pickFirst(raw, ['QtyShipped','qtyShipped','ShippedQty','shippedQty','FulfilledQty','fulfilledQty']) ?? 0) || 0;
  const remainingRaw = pickFirst(raw, ['QtyRemaining','qtyRemaining','RemainingQty','remainingQty','OutstandingQty','outstandingQty']);
  const quantity = Math.max(0, remainingRaw === undefined || remainingRaw === null || remainingRaw === '' ? ordered - shipped : Number(remainingRaw) || 0);
  return { item_code: itemCode, description, ordered_quantity: ordered, shipped_quantity: shipped, quantity };
}

app.get('/api/drawer-slides-work-orders', async (req, res) => {
  try {
    const user = await verifySignedInUserV41(req);
    const orders = await fetchCin7SalesOrdersForImport({ rows: 250 });
    const rows = [];
    for (const order of orders) {
      if (cin7IsVoidOrderV25(order)) continue;
      const orderState = `${cin7DocumentStatusV25(order)} ${cin7StageV25(order)}`.trim().toLowerCase();
      if (/\b(cancelled|canceled|closed|completed|delivered|dispatched|fulfilled|shipped|void|voided)\b/.test(orderState)) continue;
      const orderId = String(pickFirst(order, ['Id','ID','id','SalesOrderID','salesOrderId','OrderId','orderId']) || '');
      const orderNumber = cleanText(pickFirst(order, ['Code','code','OrderNumber','orderNumber','Number','number','SalesOrderNumber','salesOrderNumber']), 120);
      const workOrder = drawerSlideWorkOrderV41(order);
      const status = cin7StageV25(order) || cin7DocumentStatusV25(order) || '';
      const updatedAt = pickFirst(order, ['ModifiedDate','modifiedDate','UpdatedAt','updatedAt','LastModifiedDate','lastModifiedDate']) || null;
      normalizeCin7LineItems(order).forEach((line, index) => {
        const match = drawerSlideLineV41(line);
        if (!match || match.quantity <= 0) return;
        const lineId = cleanText(pickFirst(line.cin7_line_payload || {}, ['Id','ID','id','LineId','lineId','OrderLineId','orderLineId']), 120) || String(index + 1);
        rows.push({
          stable_key: `cin7:${orderId || orderNumber}:${lineId}`,
          cin7_order_id: orderId,
          cin7_order_number: orderNumber,
          line_id: lineId,
          work_order: workOrder,
          status: cleanText(status, 100),
          updated_at: updatedAt,
          ...match
        });
      });
    }
    rows.sort((a,b) => String(a.work_order).localeCompare(String(b.work_order), undefined, { numeric:true }) || a.description.localeCompare(b.description));
    res.json({ success:true, source:'cin7_live_sales_orders', fetched_orders:orders.length, rows, synced_at:new Date().toISOString(), requested_by:user.email });
  } catch (error) {
    res.status(/Authorization|verify Supabase user/i.test(error.message) ? 401 : 500).json({ success:false, error:error.message });
  }
});

app.get('/api/cin7-sync-window', (req, res) => {
  const explicitEnd = process.env.CIN7_SYNC_END_DATE || null;
  res.json({
    success: true,
    start: process.env.CIN7_SYNC_START_DATE || '2026-06-01',
    end: explicitEnd,
    end_mode: explicitEnd ? 'explicit_end_date_from_env' : 'open_ended_no_fixed_limit',
    note: 'v25 excludes Cin7 Void orders, cancels matching Operations rows, and deduplicates by normalized reference.'
  });
});





// ─── v24 Manual single Cin7 Sales Order import by Ref ───────────────────────
// Use this for one-off exceptions, such as a May order needed in Operations,
// without widening the normal June 1+ sync window.
function normalizeRefLooseV24(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/^cin7\s*ref\s*#?/i, '')
    .replace(/^ref\s*#?/i, '')
    .trim();
}

function cin7OrderMatchesRefV24(order, requestedRef) {
  const target = normalizeRefLooseV24(requestedRef);
  if (!target) return false;

  // Manual Add Cin7 Ref matches the reference field, never an internal ID,
  // WO or another order's sales-order-number field. Use code only if Ref is absent.
  const reference = cin7RefValueV14(order);
  const fallbackCode = pickFirst(order, ['Code','code','OrderNumber','orderNumber','Number','number','SalesOrderNumber','salesOrderNumber']);
  const values = [reference || fallbackCode].map(normalizeRefLooseV24).filter(Boolean);

  return values.includes(target);
}

function escapeCin7WhereValueV24(value) {
  return String(value || '').trim().replace(/'/g, "''");
}

async function fetchCin7SalesOrderByRefV24(ref, { rows = 250, pages = 80 } = {}) {
  const cleanRef = cleanText(ref, 120);
  if (!cleanRef) throw new Error('Missing Cin7 Ref.');

  const safeRows = Math.min(Math.max(parseInt(rows, 10) || 250, 1), 250);
  const safePages = Math.min(Math.max(parseInt(pages, 10) || 80, 1), 150);
  const escaped = escapeCin7WhereValueV24(cleanRef);

  // Try exact server-side filters first. If Cin7 accepts the where clause,
  // this avoids scanning many pages for older orders.
  const whereFields = [
    'Ref', 'Reference', 'SalesOrderRef', 'CustomerReference',
    'CustomerOrderNo', 'PONumber', 'Code', 'OrderNumber', 'Number'
  ];

  for (const field of whereFields) {
    try {
      const where = encodeURIComponent(`${field}='${escaped}'`);
      const url = `${CIN7_BASE_URL}/SalesOrders?rows=20&page=1&where=${where}`;
      const data = await cin7Fetch(url);
      const items = normalizeCin7OrderList(data);
      const exact = items.find(order => cin7OrderMatchesRefV24(order, cleanRef));
      if (exact) return { order: exact, method: `where:${field}`, scanned_pages: 1, scanned_records: items.length };
    } catch (err) {
      console.warn(`Cin7 single-ref where search failed for ${field}:`, err.message);
    }
    await sleep(120);
  }

  // Fallback: scan pages, useful if the account's SalesOrders endpoint does not
  // support a specific field in where filters.
  let scannedRecords = 0;
  for (let page = 1; page <= safePages; page++) {
    const url = `${CIN7_BASE_URL}/SalesOrders?rows=${safeRows}&page=${page}`;
    const data = await cin7Fetch(url);
    const items = normalizeCin7OrderList(data);
    scannedRecords += items.length;

    const found = items.find(order => cin7OrderMatchesRefV24(order, cleanRef));
    if (found) return { order: found, method: 'page_scan', scanned_pages: page, scanned_records: scannedRecords };

    if (!items.length || items.length < safeRows) break;
    await sleep(250);
  }

  return { order: null, method: 'not_found', scanned_pages: safePages, scanned_records: scannedRecords };
}

app.post('/api/import-cin7-order-by-ref-to-operations', async (req, res) => {
  try {
    const adminUser = await verifyAdmin(req);
    const token = getAuthToken(req);

    const ref = cleanText(req.body?.ref || req.body?.reference || req.query.ref || req.query.reference, 120);
    if (!ref) return res.status(400).json({ success: false, error: 'Missing Cin7 Ref. Example: B16997-3' });

    const rows = req.body?.rows || req.query.rows || 250;
    const pages = req.body?.pages || req.query.pages || 80;
    const found = await fetchCin7SalesOrderByRefV24(ref, { rows, pages });

    if (!found.order) {
      return res.status(404).json({
        success: false,
        error: `Cin7 Sales Order with Ref ${ref} was not found.`,
        ref,
        search_method: found.method,
        scanned_pages: found.scanned_pages,
        scanned_records: found.scanned_records
      });
    }

    const existingOperationsRowsV25 = await fetchOperationsOrdersV25(token);
    const existingMatchesV25 = operationsRowsMatchingCin7V25(existingOperationsRowsV25, found.order);

    if (cin7IsVoidOrderV25(found.order)) {
      const cancelledFromVoidV25 = await reconcileVoidCin7OrdersV25(
        [found.order],
        existingOperationsRowsV25,
        token
      );
      return res.json({
        success: true,
        ref,
        found: true,
        imported: 0,
        skipped_void: 1,
        cancelled_from_void: cancelledFromVoidV25,
        search_method: found.method,
        scanned_pages: found.scanned_pages,
        scanned_records: found.scanned_records,
        message: `Cin7 Ref ${ref} is Void. It was not imported; matching Operations records were cancelled.`
      });
    }

    if (existingMatchesV25.length) {
      const existing = existingMatchesV25[0];
      let linkedExistingV33 = 0, identityConflictsV33 = 0;
      for (const row of existingMatchesV25) {
        const link = await linkExistingCin7OrderV33(row, found.order, token);
        linkedExistingV33 += link.updated;
        if (link.conflict) identityConflictsV33 += 1;
      }
      return res.json({
        success: true,
        ref,
        found: true,
        imported: 0,
        skipped_existing: 1,
        linked_existing: linkedExistingV33,
        identity_conflicts: identityConflictsV33,
        matched_existing_by_reference: 1,
        search_method: found.method,
        scanned_pages: found.scanned_pages,
        scanned_records: found.scanned_records,
        message: `Cin7 Ref ${ref} already exists in Operations. Cin7 identifiers were checked; ${linkedExistingV33} record(s) linked, ${identityConflictsV33} conflict(s). No duplicate was created.`,
        order: {
          id: existing.id,
          order_number: existing.order_number,
          external_id: existing.external_id,
          cin7_order_id: existing.cin7_order_id,
          cin7_order_number: existing.cin7_order_number,
          cin7_reference: existing.cin7_reference,
          reference: existing.reference,
          status: existing.status
        }
      });
    }

    const normalized = normalizeCin7SalesOrderForOperations(found.order, adminUser);
    await importedInventoryV37([normalized]);
    normalized.notes = [
      normalized.notes || '',
      `Manual single-order import by Ref: ${ref}`,
      `Imported by: ${adminUser.email}`
    ].filter(Boolean).join('\n');

    const imported = await supabaseRest(
      'orders?on_conflict=external_source,external_id',
      {
        method: 'POST',
        headers: { Prefer: 'resolution=ignore-duplicates,return=representation' },
        body: JSON.stringify([normalized])
      },
      token
    );

    const insertedRows = Array.isArray(imported) ? imported : [];
    const inserted = insertedRows[0] || null;

    res.json({
      success: true,
      ref,
      found: true,
      imported: insertedRows.length,
      skipped_existing: insertedRows.length ? 0 : 1,
      search_method: found.method,
      scanned_pages: found.scanned_pages,
      scanned_records: found.scanned_records,
      message: insertedRows.length
        ? `Cin7 Ref ${ref} was imported into Operations.`
        : `Cin7 Ref ${ref} already exists in Operations. No duplicate was created.`,
      order: inserted ? {
        id: inserted.id,
        order_number: inserted.order_number,
        external_id: inserted.external_id,
        cin7_order_id: inserted.cin7_order_id,
        cin7_order_number: inserted.cin7_order_number,
        cin7_reference: inserted.cin7_reference,
        reference: inserted.reference,
        status: inserted.status
      } : {
        order_number: normalized.order_number,
        external_id: normalized.external_id,
        cin7_order_id: normalized.cin7_order_id,
        cin7_order_number: normalized.cin7_order_number,
        cin7_reference: normalized.cin7_reference,
        reference: normalized.reference,
        status: normalized.status
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// v39: Catalog-only special requests; stored, exact identities and idempotent writes.
const completeCatalogSalesOrder=require('./catalog-special-request').install(app,{verifyCatalogUser,getAuthToken,supabaseRest,cin7Fetch,CIN7_BASE_URL,fetchAllPagesSafe,normalizeCin7Product,normalizeCin7OrderList,buildCin7SalesOrder,applyApprovedInventoryV37});
require('./tapestry-quotes').install(app,{completeCatalogSalesOrder,verifyCatalogUser,getAuthToken,supabaseRest,cin7Fetch,CIN7_BASE_URL,fetchAllPagesSafe,normalizeCin7Product,buildCin7SalesOrder});

// Shipping report endpoint: isolated from existing catalog/Cin7 routes.
require('./automatic-shipping-reports').install(app, {
  sendEmail: sendGmailSmtpEmailV19,
  fetch
});

if (require.main === module) {
  if (cin7Usage.active) setInterval(cin7Usage.flush, 60_000).unref();
  app.listen(PORT, () => {
    console.log(`Proxy server running on port ${PORT}`);
  });
}

module.exports = {
  normalizeStockUnitsV26,
  importedInventoryV37,
  applyApprovedInventoryV37,
  cin7OrderMatchesRefV24,
  cin7AuditMatchV34,
  cin7IdentityPatchV33,
  app,
  cin7DocumentStatusV25,
  cin7StageV25,
  cin7IsVoidOrderV25,
  normalizeCin7SalesOrderForOperations,
  normalizeRefLooseV24,
  cin7ReferenceKeysV25,
  operationsReferenceKeysV25,
  operationsRowsMatchingCin7V25,
  normalizeCin7PurchaseOrderListV28,
  normalizeCin7PoStatusV28,
  normalizeCin7PurchaseOrderForOperationsV28,
  isCin7PoFrom2026V30
};


// --- v12 NOTE FOR CIN7 IMPORT ENDPOINT ---
// In the Cin7 import/sync mapping, add these fields to the Supabase upsert payload:
//
// const shipV12 = cin7TrackingInfoV12(cin7Order);
// const mappedStatusV12 = mapCin7StatusV12(shipV12.cin7_status, shipV12.tracking);
//
// payload.tracking = shipV12.tracking || payload.tracking || null;
// payload.tracking_number = shipV12.tracking || payload.tracking_number || null;
// payload.carrier = shipV12.carrier || payload.carrier || null;
// payload.etd = shipV12.etd || payload.etd || null;
// payload.eta = shipV12.eta || payload.eta || null;
// payload.ship_method = shipV12.ship_method || payload.ship_method || null;
// payload.cin7_status = shipV12.cin7_status || payload.cin7_status || null;
// if(mappedStatusV12) payload.status = mappedStatusV12;
//
// This lets Operations sync tracking/carrier/ETA/ETD whenever Cin7 returns those values.


// --- v13 Cin7 reference-number note ---
// AALS Operations should display and track Cin7 Sales Orders by the Cin7 Ref column.
// The import normalization above now prioritizes Ref / Reference / SalesOrderRef over invoice/order number.
// Cin7 quotes that appear in the Sales Orders list as Draft, Quote Approval Pending, or related stages
// are imported through the same SalesOrders sync endpoint and retain their Cin7 Ref.


// --- v14 Cin7 sync behavior note ---
// The sync paginates until it covers every Cin7 order from 2026-06-01 forward and sorts imports
// by Created Date and Ref so Operations visually matches the Cin7 Sales Orders list more closely.


// --- v25 Cin7 sync pagination note ---
// Sync has no fixed 350-record cap. It reads all pages needed to cover the configured start date.


// --- v16 Cin7 Sync Preserve Operations Changes ---
// Sync mode changed from merge-duplicates to ignore-duplicates.
// Existing Cin7-imported records in Operations are no longer overwritten.
// Manual Operations status/approval/tracking/notes remain saved after future Cin7 syncs.


// --- v17 Cin7 Sync Date Range ---
// Sync now imports only records inside a date window.
// Default window is current-year June and July:
// start = YYYY-06-01, end exclusive = YYYY-08-01.
// Existing Operations changes are still preserved because v16 ignore-duplicates remains active.




