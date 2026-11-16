import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import type { Employee } from '@cassidys/contracts';
import { FakeHub, PRINCIPAL, envelope } from './fake-hub';
import { smallMenu } from './fixtures/menu';
import { expectAskedAndStay, expectLeavesFreely } from './leave';
import { renderApp, navItem, queryNavItem } from './render';
let hub: FakeHub;
beforeEach(() => {
  hub = new FakeHub();
});
afterEach(() => {
  delete (globalThis as { fetch?: unknown }).fetch;
  vi.restoreAllMocks();
});

const OWNER_ID = '019a0000-0000-7000-8000-0000000000f1';
const ANA = '019a0000-0000-7000-8000-0000000000a1';
const BEN = '019a0000-0000-7000-8000-0000000000b1';
const NEW = '019a0000-0000-7000-8000-0000000000c1';
const OWNER = { ...PRINCIPAL, employee: { id: OWNER_ID, displayName: 'Cass', roleId: 'OWNER' } };
const MANAGER = {
  ...PRINCIPAL,
  employee: { id: OWNER_ID, displayName: 'Max', roleId: 'MANAGER' },
  permissions: PRINCIPAL.permissions.filter((p) => p !== 'STAFF_MANAGE'),
};

const person = (id: string, displayName: string, roleId: Employee['roleId'], active = true) => ({
  id,
  displayName,
  roleId,
  active,
  lockedUntil: null,
  createdAt: '2026-11-01T10:00:00.000Z',
});
const STAFF = [
  person(ANA, 'Ana', 'CASHIER'),
  person(OWNER_ID, 'Cass', 'OWNER'),
  person(BEN, 'Ben', 'DRIVER', false),
];

/** Typed PINs used below; none may ever show up outside a request body. */
const SECRET_PINS = ['482913', '4829', '7310', '55667', '90817'];

function setup(principal: object = OWNER) {
  return hub
    .withDraft(smallMenu())
    .withPublished(smallMenu())
    .on('GET', '/v1/auth/session', { status: 200, body: principal })
    .on('GET', '/v1/staff', { status: 200, body: { employees: STAFF } });
}

async function openStaff() {
  renderApp();
  fireEvent.click(await navItem('Staff'));
  return screen.findByRole('table', { name: 'Active staff' });
}

/** The tab's own notice (the top bar has a status of its own). */
const notice = () => within(screen.getByRole('region', { name: 'Staff' })).findByRole('status');

const type = (field: HTMLElement, value: string) => {
  fireEvent.change(field, { target: { value } });
};

/** No PIN in the page, in browser storage, or in any URL the screen called. */
function expectNoPinLeaked() {
  const text = document.body.textContent;
  const inputs = [...document.querySelectorAll('input')].map((i) => i.value);
  const dump = (s: Storage) =>
    Array.from({ length: s.length }, (_, i) => {
      const key = s.key(i) ?? '';
      return `${key}=${s.getItem(key) ?? ''}`;
    }).join(' ');
  const storage = `${dump(localStorage)} ${dump(sessionStorage)}`;
  const urls = hub.calls.map((c) => c.url).join(' ');
  for (const pin of SECRET_PINS) {
    expect(text).not.toContain(pin);
    expect(inputs).not.toContain(pin);
    expect(storage).not.toContain(pin);
    expect(urls).not.toContain(pin);
  }
}

describe('the Staff tab (w9, the owner)', () => {
  it('is a tab only for staff who may manage staff', async () => {
    setup(MANAGER).install();
    renderApp();
    await navItem('Editor');
    expect(queryNavItem('Staff')).toBeNull();
    expect(hub.calls.some((c) => c.url === '/v1/staff')).toBe(false);
  });

  it('lists people by name, role and status, with deactivated people apart', async () => {
    setup().install();
    const active = await openStaff();
    const rows = within(active).getAllByRole('row').slice(1);
    expect(rows.map((r) => r.querySelectorAll('td')[0]?.textContent)).toEqual([
      'Ana',
      'Cass (you)',
    ]);
    expect(rows[0]?.textContent).toMatch(/^AnaCashierActive/);
    const inactive = screen.getByRole('table', { name: 'Deactivated staff' });
    expect(within(inactive).getByRole('row', { name: /Ben/ }).textContent).toMatch(
      /^BenDriverDeactivated/,
    );
    // You cannot deactivate yourself or change your own role here (the hub refuses too).
    expect(screen.queryByRole('button', { name: 'Deactivate Cass' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Change the role of Cass' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Set a new PIN for Cass' })).toBeTruthy();
  });

  it('adds a person: the two PINs must match, the PIN is sent once and then forgotten', async () => {
    setup()
      .on('POST', '/v1/staff', (call) => ({
        status: 201,
        body: person(NEW, (call.body as { displayName: string }).displayName, 'COOK'),
      }))
      .install();
    await openStaff();
    fireEvent.click(screen.getByRole('button', { name: 'Add a person' }));
    const form = screen.getByRole('form', { name: 'Add a person' });
    const pin = within(form).getByLabelText(/^PIN/);
    const again = within(form).getByLabelText('Type the PIN again');
    for (const field of [pin, again]) {
      expect(field.getAttribute('type')).toBe('password');
      expect(field.getAttribute('inputmode')).toBe('numeric');
      expect(field.getAttribute('autocomplete')).toBe('new-password');
    }
    // Every role, by its name.
    const roles = within(form).getByLabelText('Role');
    expect([...roles.querySelectorAll('option')].map((o) => o.textContent)).toEqual([
      'Cashier',
      'Cook',
      'Driver',
      'Manager',
      'Owner',
    ]);

    type(within(form).getByLabelText('Name'), '  Dee  ');
    fireEvent.change(roles, { target: { value: 'COOK' } });
    type(pin, '482913');
    type(again, '482914');
    fireEvent.click(within(form).getByRole('button', { name: 'Add person' }));
    expect(within(form).getByRole('alert').textContent).toBe(
      'The two PINs do not match; type them again',
    );
    expect(hub.callsTo('POST', '/v1/staff')).toHaveLength(0);
    expect((pin as HTMLInputElement).value).toBe('');
    expect((again as HTMLInputElement).value).toBe('');

    type(pin, '482913');
    type(again, '482913');
    fireEvent.click(within(form).getByRole('button', { name: 'Add person' }));
    expect((await notice()).textContent).toMatch(/Dee was added/);
    const sent = hub.callsTo('POST', '/v1/staff');
    expect(sent.map((c) => c.body)).toEqual([
      { displayName: 'Dee', roleId: 'COOK', pin: '482913' },
    ]);
    // The form is gone and the list was reloaded.
    expect(screen.queryByRole('form', { name: 'Add a person' })).toBeNull();
    expect(hub.callsTo('GET', '/v1/staff').length).toBeGreaterThan(1);
    expectNoPinLeaked();
  });

  it('shows the hub’s refusal in its own words and keeps no PIN after it', async () => {
    let answer = envelope(409, 'PIN_IN_USE', 'That PIN is already in use; choose another');
    setup()
      .on('POST', '/v1/staff', () => answer)
      .install();
    await openStaff();
    fireEvent.click(screen.getByRole('button', { name: 'Add a person' }));
    const form = screen.getByRole('form', { name: 'Add a person' });
    type(within(form).getByLabelText('Name'), 'Dee');
    type(within(form).getByLabelText(/^PIN/), '4829');
    type(within(form).getByLabelText('Type the PIN again'), '4829');
    fireEvent.click(within(form).getByRole('button', { name: 'Add person' }));
    expect((await within(form).findByRole('alert')).textContent).toBe(
      'That PIN is already in use; choose another (PIN_IN_USE)',
    );
    expect(within(form).getByLabelText<HTMLInputElement>(/^PIN/).value).toBe('');
    // The name stays, so only the PIN needs typing again.
    expect(within(form).getByLabelText<HTMLInputElement>('Name').value).toBe('Dee');

    // A PIN of the wrong shape: the hub's rule, not "Invalid body".
    answer = envelope(400, 'VALIDATION_FAILED', 'Invalid body', {
      details: {
        issues: [{ path: 'pin', message: 'PIN is 4 to 6 digits', code: 'invalid_format' }],
      },
    });
    type(within(form).getByLabelText(/^PIN/), '55667');
    type(within(form).getByLabelText('Type the PIN again'), '55667');
    fireEvent.click(within(form).getByRole('button', { name: 'Add person' }));
    await waitFor(() => {
      expect(within(form).getByRole('alert').textContent).toBe('PIN is 4 to 6 digits');
    });
    expectNoPinLeaked();
  });

  it('sets a new PIN, typed twice', async () => {
    setup().on('POST', `/v1/staff/${ANA}/pin`, { status: 204 }).install();
    await openStaff();
    fireEvent.click(screen.getByRole('button', { name: 'Set a new PIN for Ana' }));
    const form = screen.getByRole('form', { name: 'New PIN for Ana' });
    const pin = within(form).getByLabelText(/^New PIN/);
    expect(pin.getAttribute('type')).toBe('password');
    type(pin, '7310');
    fireEvent.click(within(form).getByRole('button', { name: 'Save PIN' }));
    expect(within(form).getByRole('alert').textContent).toBe('Type the PIN in both fields');
    type(within(form).getByLabelText(/^New PIN/), '7310');
    type(within(form).getByLabelText('Type the PIN again'), '7310');
    fireEvent.click(within(form).getByRole('button', { name: 'Save PIN' }));
    expect((await notice()).textContent).toBe('Ana has a new PIN.');
    expect(hub.callsTo('POST', `/v1/staff/${ANA}/pin`).map((c) => c.body)).toEqual([
      { pin: '7310' },
    ]);
    expectNoPinLeaked();
  });

  it('asks before deactivating, naming the person, and shows a refusal', async () => {
    let answer: { status: number; body?: unknown } = envelope(
      409,
      'LAST_OWNER',
      'The shop needs at least one active owner',
    );
    setup()
      .on('POST', `/v1/staff/${ANA}/deactivate`, () => answer)
      .install();
    await openStaff();
    fireEvent.click(screen.getByRole('button', { name: 'Deactivate Ana' }));
    expect(hub.callsTo('POST', `/v1/staff/${ANA}/deactivate`)).toHaveLength(0);
    const form = screen.getByRole('form', { name: 'Deactivate Ana' });
    expect(within(form).getByRole('heading').textContent).toBe('Deactivate Ana?');

    // Changed your mind: nothing is sent.
    fireEvent.click(within(form).getByRole('button', { name: 'Keep Ana' }));
    expect(screen.queryByRole('form', { name: 'Deactivate Ana' })).toBeNull();
    expect(hub.callsTo('POST', `/v1/staff/${ANA}/deactivate`)).toHaveLength(0);

    fireEvent.click(screen.getByRole('button', { name: 'Deactivate Ana' }));
    const again = screen.getByRole('form', { name: 'Deactivate Ana' });
    fireEvent.click(within(again).getByRole('button', { name: 'Deactivate Ana' }));
    expect((await within(again).findByRole('alert')).textContent).toBe(
      'The shop needs at least one active owner (LAST_OWNER)',
    );

    answer = { status: 204 };
    fireEvent.click(within(again).getByRole('button', { name: 'Deactivate Ana' }));
    expect((await notice()).textContent).toMatch(/Ana was deactivated/);
    expect(hub.callsTo('POST', `/v1/staff/${ANA}/deactivate`)).toHaveLength(2);
  });

  it('sends one request per press, however fast the presses come', async () => {
    let release: (() => void) | undefined;
    setup().on('POST', `/v1/staff/${ANA}/deactivate`, { status: 204 }).install();
    // Hold the hub's answer so the second press lands while the first is still running.
    const fetchMock = vi.mocked(globalThis.fetch);
    const real = fetchMock.getMockImplementation();
    if (real === undefined) throw new Error('the fake hub is not installed');
    fetchMock.mockImplementation(async (input, init) => {
      if (typeof input === 'string' && input.endsWith('/deactivate'))
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      return real(input, init);
    });
    await openStaff();
    fireEvent.click(screen.getByRole('button', { name: 'Deactivate Ana' }));
    const form = screen.getByRole('form', { name: 'Deactivate Ana' });
    fireEvent.submit(form);
    fireEvent.submit(form);
    fireEvent.click(within(form).getByRole('button', { name: 'Deactivating…' }));
    expect(
      within(form).getByRole<HTMLButtonElement>('button', { name: 'Deactivating…' }).disabled,
    ).toBe(true);
    release?.();
    await notice();
    expect(hub.callsTo('POST', `/v1/staff/${ANA}/deactivate`)).toHaveLength(1);
  });

  it('changes a role', async () => {
    setup()
      .on('POST', `/v1/staff/${ANA}/role`, { status: 200, body: person(ANA, 'Ana', 'MANAGER') })
      .install();
    await openStaff();
    fireEvent.click(screen.getByRole('button', { name: 'Change the role of Ana' }));
    const form = screen.getByRole('form', { name: 'Change the role of Ana' });
    const select = within(form).getByLabelText<HTMLSelectElement>('Role');
    expect(select.value).toBe('CASHIER');
    fireEvent.change(select, { target: { value: 'MANAGER' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Save role' }));
    expect((await notice()).textContent).toBe('Ana is now Manager.');
    expect(hub.callsTo('POST', `/v1/staff/${ANA}/role`).map((c) => c.body)).toEqual([
      { roleId: 'MANAGER' },
    ]);
  });

  it('renames a person: trimmed, sent once, no PIN involved (w13)', async () => {
    setup()
      .on('POST', `/v1/staff/${ANA}/name`, (call) => ({
        status: 200,
        body: person(ANA, (call.body as { displayName: string }).displayName, 'CASHIER'),
      }))
      .install();
    await openStaff();
    fireEvent.click(screen.getByRole('button', { name: 'Rename Ana' }));
    const form = screen.getByRole('form', { name: 'Rename Ana' });
    const name = within(form).getByLabelText<HTMLInputElement>('Name');
    expect(name.value).toBe('Ana');
    expect(name.maxLength).toBe(60);
    // No PIN field on this form.
    expect(form.querySelector('input[type="password"]')).toBeNull();

    type(name, '   ');
    fireEvent.click(within(form).getByRole('button', { name: 'Save name' }));
    expect(within(form).getByRole('alert').textContent).toBe('Enter their name');
    expect(hub.callsTo('POST', `/v1/staff/${ANA}/name`)).toHaveLength(0);

    type(name, '  Ana Ruiz ');
    fireEvent.click(within(form).getByRole('button', { name: 'Save name' }));
    expect((await notice()).textContent).toBe('Ana is now called Ana Ruiz.');
    expect(hub.callsTo('POST', `/v1/staff/${ANA}/name`).map((c) => c.body)).toEqual([
      { displayName: 'Ana Ruiz' },
    ]);
    expect(screen.queryByRole('form', { name: 'Rename Ana' })).toBeNull();
  });

  it('lets you rename yourself, and shows a refusal in the hub’s words', async () => {
    setup()
      .on(
        'POST',
        `/v1/staff/${BEN}/name`,
        envelope(400, 'VALIDATION_FAILED', 'Invalid body', {
          details: {
            issues: [
              { path: 'displayName', message: 'A name is at most 60 characters', code: 'too_big' },
            ],
          },
        }),
      )
      .install();
    await openStaff();
    expect(screen.getByRole('button', { name: 'Rename Cass' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Rename Ben' }));
    const form = screen.getByRole('form', { name: 'Rename Ben' });
    type(within(form).getByLabelText('Name'), 'Benny');
    fireEvent.click(within(form).getByRole('button', { name: 'Save name' }));
    expect((await within(form).findByRole('alert')).textContent).toBe(
      'A name is at most 60 characters',
    );
    // The same name again sends nothing.
    fireEvent.click(within(form).getByRole('button', { name: 'Cancel' }));
    fireEvent.click(screen.getByRole('button', { name: 'Rename Cass' }));
    fireEvent.click(
      within(screen.getByRole('form', { name: 'Rename Cass' })).getByRole('button', {
        name: 'Save name',
      }),
    );
    expect(screen.queryByRole('form', { name: 'Rename Cass' })).toBeNull();
    expect(hub.callsTo('POST', `/v1/staff/${OWNER_ID}/name`)).toHaveLength(0);
  });

  it('puts every row action in the finger-sized Staff action group', async () => {
    setup().install();
    const active = await openStaff();
    const groups = [...document.querySelectorAll('.staff-actions')];
    expect(groups.length).toBe(STAFF.length);
    for (const button of within(active).getAllByRole('button'))
      expect(button.closest('.staff-actions')).not.toBeNull();
    // The 44 px height and 8 px gap live on `.staff-actions` in styles.css; the test runner
    // loads no CSS, so this checks every row action sits in that group and nowhere else.
    expect(document.querySelectorAll('.staff-actions .btn').length).toBe(
      document.querySelectorAll('tbody .btn').length,
    );
  });

  it('reactivates someone with a new PIN', async () => {
    setup().on('POST', `/v1/staff/${BEN}/reactivate`, { status: 204 }).install();
    await openStaff();
    fireEvent.click(screen.getByRole('button', { name: 'Reactivate Ben' }));
    const form = screen.getByRole('form', { name: 'Reactivate Ben' });
    type(within(form).getByLabelText(/^New PIN/), '90817');
    type(within(form).getByLabelText('Type the PIN again'), '90817');
    fireEvent.click(within(form).getByRole('button', { name: 'Reactivate Ben' }));
    expect((await notice()).textContent).toMatch(/Ben is active again/);
    expect(hub.callsTo('POST', `/v1/staff/${BEN}/reactivate`).map((c) => c.body)).toEqual([
      { pin: '90817' },
    ]);
    expectNoPinLeaked();
  });

  // Backlog 9: what is typed in a panel joins the shared "Leave without saving?".
  it('asks before leaving with a person half added; another panel asks too; Cancel asks nothing', async () => {
    setup().install();
    await openStaff();
    fireEvent.click(screen.getByRole('button', { name: 'Add a person' }));
    const name = () =>
      within(screen.getByRole('form', { name: 'Add a person' })).getByLabelText<HTMLInputElement>(
        'Name',
      );
    type(name(), 'Sam');
    await expectAskedAndStay('Editor', 'the new staff member Sam');
    expect(name().value).toBe('Sam');
    // Opening another panel in its place asks the same question.
    fireEvent.click(screen.getByRole('button', { name: 'Rename Ana' }));
    const ask = await screen.findByRole('alertdialog', { name: 'Leave without saving?' });
    expect(ask.textContent).toContain('Your changes to the new staff member Sam will be lost.');
    fireEvent.click(within(ask).getByRole('button', { name: 'Stay' }));
    await waitFor(() => {
      expect(screen.queryByRole('alertdialog')).toBeNull();
    });
    expect(name().value).toBe('Sam');
    // Cancel is the owner throwing it away: no question, and nothing left to lose.
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    await expectLeavesFreely('Editor', 'Menu: Editor');
  });

  it('a rename typed asks first; after it is saved nothing is asked', async () => {
    setup()
      .on('POST', `/v1/staff/${ANA}/name`, (call) => ({
        status: 200,
        body: person(ANA, (call.body as { displayName: string }).displayName, 'CASHIER'),
      }))
      .install();
    await openStaff();
    fireEvent.click(screen.getByRole('button', { name: 'Rename Ana' }));
    const form = screen.getByRole('form', { name: 'Rename Ana' });
    type(within(form).getByLabelText('Name'), 'Ana Ruiz');
    await expectAskedAndStay('Editor', 'the name of Ana');
    fireEvent.click(within(form).getByRole('button', { name: 'Save name' }));
    expect((await notice()).textContent).toBe('Ana is now called Ana Ruiz.');
    await expectLeavesFreely('Editor', 'Menu: Editor');
  });
});
