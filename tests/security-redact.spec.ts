import { describe, it, expect } from 'bun:test';
import { REDACTED, isSensitiveKey, redactSensitive } from '../src/security';

describe('redactSensitive', () => {
  it('redacts nested gateway customer data and keeps the diagnostic fields', () => {
    const payload = {
      event: 'transaction.updated',
      data: {
        transaction: {
          id: 'tx_1',
          status: 'APPROVED',
          amount_in_cents: 1200000,
          currency: 'COP',
          customer_email: 'ana@example.test',
          customer_data: {
            full_name: 'Ana Gómez',
            phone_number: '3001234567',
            legal_id: '1020304050',
            legal_id_type: 'CC',
          },
          billing_data: { address_line_1: 'Calle 1 #2-3' },
          payment_method: { type: 'CARD', extra: { brand: 'visa', last_four: '4242' } },
        },
      },
    };

    const clean: any = redactSensitive(payload);

    expect(clean.event).toBe('transaction.updated');
    expect(clean.data.transaction.id).toBe('tx_1');
    expect(clean.data.transaction.status).toBe('APPROVED');
    expect(clean.data.transaction.amount_in_cents).toBe(1200000);
    expect(clean.data.transaction.customer_email).toBe(REDACTED);
    expect(clean.data.transaction.customer_data).toBe(REDACTED);
    expect(clean.data.transaction.billing_data).toBe(REDACTED);
    expect(clean.data.transaction.payment_method.type).toBe('CARD');
    expect(clean.data.transaction.payment_method.extra.brand).toBe('visa');

    expect(JSON.stringify(clean)).not.toContain('Ana');
    expect(JSON.stringify(clean)).not.toContain('3001234567');
    expect(JSON.stringify(clean)).not.toContain('1020304050');
    expect(JSON.stringify(clean)).not.toContain('ana@example.test');
  });

  it('redacts secrets and credentials too', () => {
    const clean: any = redactSensitive({ apiKey: 'k', private_key: 'p', authorization: 'Bearer x', keep: 1 });
    expect(clean.apiKey).toBe(REDACTED);
    expect(clean.private_key).toBe(REDACTED);
    expect(clean.authorization).toBe(REDACTED);
    expect(clean.keep).toBe(1);
  });

  it('leaves primitives and common fields alone', () => {
    expect(redactSensitive('plain')).toBe('plain');
    expect(redactSensitive(7)).toBe(7);
    expect(redactSensitive(null)).toBeNull();
    expect((redactSensitive({ name: 'Order #3' }) as any).name).toBe('Order #3');
    expect(isSensitiveKey('full_name')).toBe(true);
    expect(isSensitiveKey('name')).toBe(false);
  });

  it('matches whole key names, not fragments of them', () => {
    const survivors = {
      unit: 2,
      unit_amount: 1500,
      unitPrice: 1500,
      order_number: 'ORD-1001',
      reference_number: 'REF-7',
      init_point: 'https://gateway.test/pay/abc',
      initialized: true,
      initiated_at: '2026-09-20T10:00:00Z',
      ip_address: '181.49.0.1',
      company: 'Taller Bogota',
      panel: 'admin',
      expansion: 'none',
      capacity: 12,
      placeholder: 'Escribe aqui',
      documentUrl: 'https://cdn.test/invoice.pdf',
      monitoring: 'on',
      definition: 'x',
      quantity: 3,
      state: 'open',
      status: 'APPROVED',
    };

    const clean: any = redactSensitive(survivors);
    for (const [key, value] of Object.entries(survivors)) {
      expect([key, clean[key]]).toEqual([key, value]);
    }
  });

  it('still catches the whole-name and affixed forms', () => {
    const clean: any = redactSensitive({
      nit: '900123456-7',
      card_number: '4242424242424242',
      x_customer_email: 'ana@example.test',
      client_secret: 's',
      partner_api_key: 'k',
      address_line_1: 'Calle 1 #2-3',
      legal_id_type: 'CC',
      cvv: '123',
      p_key: 'pk',
    });
    for (const key of Object.keys(clean)) expect(clean[key]).toBe(REDACTED);

    expect(isSensitiveKey('unit_amount')).toBe(false);
    expect(isSensitiveKey('order_number')).toBe(false);
    expect(isSensitiveKey('init_point')).toBe(false);
    expect(isSensitiveKey('ip_address')).toBe(false);
    expect(isSensitiveKey('nit')).toBe(true);
    expect(isSensitiveKey('fullName')).toBe(true);
  });

  it('is bounded, so an untrusted payload cannot drive an unbounded walk', () => {
    let deep: any = { leaf: true };
    for (let i = 0; i < 40; i++) deep = { nested: deep };
    expect(() => redactSensitive(deep)).not.toThrow();
    expect(JSON.stringify(redactSensitive(deep))).toContain('[truncated]');

    const wide = { items: Array.from({ length: 500 }, (_, i) => ({ i })) };
    const clean: any = redactSensitive(wide);
    expect(clean.items.length).toBeLessThanOrEqual(51);
  });

  it('does not mutate its input', () => {
    const original = { customer_data: { full_name: 'Ana' } };
    redactSensitive(original);
    expect(original.customer_data.full_name).toBe('Ana');
  });
});
