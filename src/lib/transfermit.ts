import crypto from "crypto";
import dns from "dns/promises";
import https from "https";

export interface TransfermitPaymentData {
  paymentType: "DEPOSIT";
  paymentMethod: "BASIC_CARD" | "APPLEPAYTOKEN";
  amount: number;
  currency: string;
  description: string;
  referenceId: string;
  customer: {
    referenceId: string;
    firstName: string;
    lastName: string;
    email: string;
    phone: string;
    ip?: string;
    locale?: string;
  };
  billingAddress: {
    addressLine1: string;
    addressLine2?: string;
    city: string;
    countryCode: string;
    postalCode: string;
    state?: string;
  };
  returnUrl: string;
  webhookUrl: string;
}

export interface TransfermitRefundData {
  paymentType: "REFUND";
  parentPaymentId: string;
  amount: number;
  currency: string;
}

function getApiUrl(methodType: string): string {
  const envUrl = process.env.TRANSFERMIT_API_URL;
  if (envUrl) {
    return `${envUrl.replace(/\/$/, "")}/api/v1/payments`;
  }
  
  if (methodType === "applepay_visa" || methodType === "applepay_mastercard") {
    const isTest = process.env.TRANSFERMIT_TEST_MODE === "true";
    const baseUrl = isTest ? "https://app-demo.transfermit.com" : "https://app.transfermit.com";
    return `${baseUrl}/api/v1/payments`;
  }
  
  return "https://app.transfermit.com/api/v1/payments";
}

// Vercel functions have no IPv6 egress, and individual TCP connects to
// Transfermit's Cloudflare edge occasionally hang (seen as 10 s
// UND_ERR_CONNECT_TIMEOUT from global fetch, failing ~70% of checkouts on
// 2026-12-11). So we talk to the API over IPv4 only, with a short connect
// timeout, rotating across the A records. A request is retried ONLY when the
// TLS connection never came up, i.e. nothing was sent and no payment can have
// been created — anything after that is surfaced as-is.
const CONNECT_TIMEOUT_MS = 4000;
const RESPONSE_TIMEOUT_MS = 25000;
const MAX_ATTEMPTS = 4;

class NotSentError extends Error {}

async function resolveIPv4(hostname: string): Promise<string[]> {
  try {
    const ips = await dns.resolve4(hostname);
    if (ips.length) return ips;
  } catch {
    // fall through to the system resolver
  }
  const all = await dns.lookup(hostname, { all: true, family: 4 });
  return all.map((a) => a.address);
}

function postOnce(url: URL, ip: string, headers: Record<string, string>, body: string) {
  return new Promise<{ status: number; text: string }>((resolve, reject) => {
    let connected = false;
    const req = https.request({
      host: ip,
      servername: url.hostname, // SNI + certificate check against the real hostname
      port: url.port || 443,
      path: url.pathname + url.search,
      method: "POST",
      agent: false,
      headers: { ...headers, Host: url.hostname, "Content-Length": Buffer.byteLength(body).toString() },
    });

    const connectTimer = setTimeout(() => {
      req.destroy(new NotSentError(`connect timeout after ${CONNECT_TIMEOUT_MS}ms (${ip})`));
    }, CONNECT_TIMEOUT_MS);

    req.on("socket", (socket) => {
      socket.once("secureConnect", () => {
        connected = true;
        clearTimeout(connectTimer);
        req.setTimeout(RESPONSE_TIMEOUT_MS, () => {
          req.destroy(new Error(`no response within ${RESPONSE_TIMEOUT_MS}ms (${ip})`));
        });
      });
    });

    req.on("response", (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") }));
      res.on("error", reject);
    });

    req.on("error", (err) => {
      clearTimeout(connectTimer);
      if (!connected && !(err instanceof NotSentError)) {
        reject(new NotSentError(`${(err as NodeJS.ErrnoException).code || err.message} (${ip})`));
      } else {
        reject(err);
      }
    });

    req.end(body);
  });
}

async function transfermitPost(apiUrl: string, apiKey: string, payload: unknown) {
  const url = new URL(apiUrl);
  const body = JSON.stringify(payload);
  const headers = {
    Authorization: `Bearer ${apiKey}`,
    "Content-Type": "application/json",
    Accept: "application/json",
    "User-Agent": "Transfermit-NextJS/1.0",
  };

  const ips = await resolveIPv4(url.hostname);
  if (!ips.length) throw new Error(`Could not resolve ${url.hostname} to an IPv4 address`);

  let lastError: unknown;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const ip = ips[attempt % ips.length];
    try {
      return await postOnce(url, ip, headers, body);
    } catch (err) {
      if (!(err instanceof NotSentError)) throw err;
      lastError = err;
      console.warn(`[Transfermit] attempt ${attempt + 1}/${MAX_ATTEMPTS} could not connect: ${err.message}`);
      await new Promise((r) => setTimeout(r, 300 * (attempt + 1)));
    }
  }
  throw lastError;
}

function resolveApiKey(methodType: string): string {
  let rawApiKey = process.env.TRANSFERMIT_API_KEY;

  if (methodType === "applepay_visa") {
    rawApiKey = process.env.TRANSFERMIT_VISA_API_KEY || process.env.TRANSFERMIT_API_KEY;
  } else if (methodType === "applepay_mastercard") {
    rawApiKey = process.env.TRANSFERMIT_MASTERCARD_API_KEY || process.env.TRANSFERMIT_API_KEY;
  }

  if (!rawApiKey) {
    throw new Error(`TRANSFERMIT_API_KEY is not configured in .env for ${methodType}`);
  }
  return rawApiKey.replace(/^["']|["']$/g, "");
}

/**
 * Creates a payment with Transfermit
 */
export async function createTransfermitPayment(
  data: Omit<TransfermitPaymentData, "paymentMethod"> & { paymentMethod: "BASIC_CARD" | "APPLEPAYTOKEN" },
  methodType: string
) {
  const apiKey = resolveApiKey(methodType);
  const { status, text } = await transfermitPost(getApiUrl(methodType), apiKey, data);

  if (status < 200 || status >= 300) {
    throw new Error(`Transfermit API error (${status}): ${text}`);
  }

  return JSON.parse(text);
}

/**
 * Creates a refund with Transfermit
 */
export async function createTransfermitRefund(data: TransfermitRefundData, methodType: string) {
  const apiKey = resolveApiKey(methodType);
  const { status, text } = await transfermitPost(getApiUrl(methodType), apiKey, data);

  if (status < 200 || status >= 300) {
    throw new Error(`Transfermit Refund API error (${status}): ${text}`);
  }

  return JSON.parse(text);
}

/**
 * Verifies webhook signature sent by Transfermit
 */
export function verifyTransfermitSignature(rawBody: string, signature: string, secretKey: string): boolean {
  if (!signature) {
    return false;
  }

  const expectedSignature = crypto
    .createHmac("sha256", secretKey)
    .update(rawBody)
    .digest("hex");

  const sigBuffer = Buffer.from(signature.toLowerCase(), "hex");
  const expectedBuffer = Buffer.from(expectedSignature.toLowerCase(), "hex");

  if (sigBuffer.length !== expectedBuffer.length) {
    return false;
  }

  return crypto.timingSafeEqual(sigBuffer, expectedBuffer);
}
