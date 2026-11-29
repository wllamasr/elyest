/** Recursive redaction of personal and secret data. Keeps the structure's shape and is bounded so an untrusted payload cannot force an unbounded walk. */

const MAX_DEPTH = 6;
const MAX_NODES = 500;
const MAX_ARRAY_ITEMS = 50;

export const REDACTED = '[redacted]';

/** Key names whose value never belongs in a log or stored response. Matched on the WHOLE normalised key, never a fragment (`nit` would hit `unit_price`). */
const EXACT_SENSITIVE = new Set([
  'email', 'emails', 'mail', 'correo',
  'phone', 'phonenumber', 'cellphone', 'mobile', 'mobilephone', 'celular', 'telefono', 'telefone',
  // Names of people (never `name` on its own: orders, plans and products all have one)
  'fullname', 'firstname', 'lastname', 'surname', 'customername', 'holder', 'holdername',
  'cardholder', 'cardholdername', 'nombrecompleto', 'apellido',
  'legalid', 'legalidtype', 'legalidnumber', 'document', 'documento', 'documenttype',
  'documentnumber', 'docnumber', 'doctype', 'cedula', 'nit', 'dni', 'taxid', 'rut',
  'direccion', 'street', 'street1', 'street2', 'city', 'ciudad', 'postal',
  'postalcode', 'zip', 'zipcode', 'codigopostal',
  'customerdata', 'billingdata', 'shippingdata', 'customerinfo', 'billinginfo', 'shippinginfo',
  'cardnumber', 'cvc', 'cvv', 'cvn', 'securitycode', 'pan',
  'password', 'passwd', 'secret', 'apikey', 'privatekey', 'pkey',
  'accesstoken', 'refreshtoken', 'idtoken', 'clientsecret', 'authorization',
  'cookie', 'setcookie', 'sessionid',
]);

/** Whole-key prefixes (`address`, `legal_id_type`, ...); `ip_address` must NOT be swept up since it keeps log lines traceable. */
const SENSITIVE_PREFIX = [
  'address', 'legalid', 'customerdata', 'billingdata', 'shippingdata', 'cardholder', 'cardnumber',
];

/** Whole-key suffixes, so `x_customer_email` and `client_secret` are covered. */
const SENSITIVE_SUFFIX = [
  'email', 'password', 'secret', 'apikey', 'privatekey', 'accesstoken', 'refreshtoken',
  'cardnumber', 'cvv', 'cvc',
];

/** Lower-case and drop the separators, so `full_name`, `fullName` and `full-name` are one key. */
function normaliseKey(key: string): string {
  return key.toLowerCase().replace(/[\s_\-.]/g, '');
}

export function isSensitiveKey(key: string): boolean {
  const k = normaliseKey(key);
  if (EXACT_SENSITIVE.has(k)) return true;
  if (SENSITIVE_PREFIX.some((prefix) => k.startsWith(prefix))) return true;
  return SENSITIVE_SUFFIX.some((suffix) => k.endsWith(suffix));
}

/**
 * Returns a copy with sensitive values replaced. Primitives pass through;
 * anything past the depth or node budget becomes `'[truncated]'`.
 */
export function redactSensitive<T>(value: T): T {
  let budget = MAX_NODES;

  const walk = (node: any, depth: number): any => {
    if (node === null || typeof node !== 'object') return node;
    if (depth > MAX_DEPTH) return '[truncated]';
    if (budget-- <= 0) return '[truncated]';

    if (Array.isArray(node)) {
      const items = node.slice(0, MAX_ARRAY_ITEMS).map((item) => walk(item, depth + 1));
      if (node.length > MAX_ARRAY_ITEMS) items.push('[truncated]');
      return items;
    }

    if (node instanceof Date) return node;

    const out: Record<string, any> = {};
    for (const [key, child] of Object.entries(node)) {
      out[key] = isSensitiveKey(key) ? REDACTED : walk(child, depth + 1);
    }
    return out;
  };

  return walk(value, 0) as T;
}
