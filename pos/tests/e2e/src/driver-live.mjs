// Extends the local-only CRM runner; operational declarations only, no cash movement.
/* global getComputedStyle */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

export async function checkDriverShifts({ page, context, headers, report, shot }) {
  const origin = 'http://localhost:5173';
  const drivers = [],
    shifts = [];
  let intercepted = false;
  const path = `${origin}/v1/driver-shifts/commands`;
  const post = async (route, data, status = 200) => {
    const response = await context.request.post(`${origin}/v1${route}`, {
      headers: { ...(await headers()), 'idempotency-key': randomUUID() },
      data,
    });
    assert.equal(response.status(), status, `${route}: ${await response.text()}`);
    return status === 204 ? undefined : response.json();
  };
  const getShift = async (id) => {
    const response = await context.request.get(`${origin}/v1/driver-shifts/${id}`, {
      headers: await headers(),
    });
    assert.equal(response.status(), 200);
    return response.json();
  };
  const rosterScreen = async () => {
    await page.getByRole('button', { name: 'Orders', exact: true }).click();
    await page.getByRole('button', { name: 'New order', exact: true }).click();
    await page.keyboard.press('F4');
    await page.getByRole('heading', { name: 'Driver shifts', exact: true }).waitFor();
  };
  const commandReply = () =>
    page.waitForResponse(
      (response) => response.request().method() === 'POST' && response.url() === path,
    );
  try {
    for (const letter of ['A', 'B'])
      drivers.push(
        await post(
          '/staff',
          {
            displayName: `DEV DRIVER ${letter} ${randomUUID()}`,
            roleId: 'DRIVER',
            pin: letter === 'A' ? '6789' : '6790',
          },
          201,
        ),
      );
    const driver = drivers[0];
    await rosterScreen();
    await page
      .getByRole('button', { name: `Start driver shift: ${driver.displayName}`, exact: true })
      .click();
    const bank = page.getByLabel('Starting bank (USD)', { exact: true });
    assert.equal(await bank.inputValue(), '');
    assert.ok(
      await bank.evaluate(
        (element) => Number(getComputedStyle(element).fontSize.replace('px', '')) >= 18,
      ),
    );
    await bank.fill('20.05');
    const attempts = [];
    let committed;
    await context.route(path, async (route) => {
      const body = route.request().postDataJSON();
      if (body.type !== 'OPEN' || body.employeeId !== driver.id) return route.continue();
      attempts.push({ key: route.request().headers()['idempotency-key'], body });
      if (!committed) {
        const response = await route.fetch();
        assert.equal(response.status(), 200);
        committed = await response.json();
        shifts.push(committed.shiftId);
      }
      await route.abort('failed');
    });
    intercepted = true;
    await page.getByRole('button', { name: 'Start driver shift', exact: true }).click();
    await page
      .getByText('The saved change is awaiting hub confirmation. Close this panel to retry it.', {
        exact: true,
      })
      .waitFor();
    await shot('driver-pending');
    await page.reload();
    await rosterScreen();
    await page.getByRole('button', { name: 'Retry saved shift change', exact: true }).waitFor();
    await context.unroute(path);
    intercepted = false;
    const replayed = page.waitForRequest(
      (request) => request.method() === 'POST' && request.url() === path,
    );
    const [response] = await Promise.all([
      commandReply(),
      page.getByRole('button', { name: 'Retry saved shift change', exact: true }).click(),
    ]);
    assert.equal(response.status(), 200);
    const replay = await replayed;
    assert.equal(replay.headers()['idempotency-key'], attempts[0].key);
    assert.deepEqual(replay.postDataJSON(), attempts[0].body);
    await page
      .getByRole('button', { name: 'Retry saved shift change', exact: true })
      .waitFor({ state: 'hidden' });
    assert.ok(committed);
    assert.equal((await getShift(committed.shiftId)).version, 1);
    assert.equal((await getShift(committed.shiftId)).bankCents, 2005);
    const manage = () =>
      page.getByRole('button', { name: `Manage ${driver.displayName}`, exact: true }).click();
    await manage();
    await page.getByText('Declared starting bank: $20.05', { exact: true }).waitFor();
    const target = await page
      .getByRole('button', { name: 'Mark unavailable', exact: true })
      .boundingBox();
    assert.ok(target && target.height >= 56);
    await shot('driver-bank');
    for (const label of ['Mark unavailable', 'Mark available']) {
      const [reply] = await Promise.all([
        commandReply(),
        page.getByRole('button', { name: label, exact: true }).click(),
      ]);
      assert.equal(reply.status(), 200);
      await page.getByRole('dialog').waitFor({ state: 'hidden' });
      await manage();
      await page.getByText('Declared starting bank: $20.05', { exact: true }).waitFor();
    }
    await page.getByRole('button', { name: 'End driver shift', exact: true }).click();
    const confirmBox = await page
      .getByRole('button', { name: 'Confirm end of shift', exact: true })
      .boundingBox();
    const keepBox = await page
      .getByRole('button', { name: 'Keep shift open', exact: true })
      .boundingBox();
    assert.ok(
      confirmBox &&
        keepBox &&
        (keepBox.x - confirmBox.x - confirmBox.width >= 8 ||
          keepBox.y - confirmBox.y - confirmBox.height >= 8),
    );
    assert.equal((await getShift(committed.shiftId)).status, 'OPEN');
    const [closed] = await Promise.all([
      commandReply(),
      page.getByRole('button', { name: 'Confirm end of shift', exact: true }).click(),
    ]);
    assert.equal(closed.status(), 200);
    await page.getByRole('dialog').waitFor({ state: 'hidden' });
    const final = await getShift(committed.shiftId);
    assert.equal(final.status, 'CLOSED');
    assert.equal(final.bankCents, 2005);
    assert.equal(final.version, 4);
    await shot('driver-roster');
    const driverPage = await context.newPage();
    try {
      await driverPage.goto(origin);
      await driverPage.getByRole('button', { name: driver.displayName, exact: true }).click();
      for (const digit of '6789')
        await driverPage.getByRole('button', { name: digit, exact: true }).click();
      await driverPage.getByRole('button', { name: 'Sign in', exact: true }).click();
      await driverPage.getByRole('heading', { name: 'Driver shifts', exact: true }).waitFor();
      await driverPage
        .getByRole('button', { name: `Start driver shift: ${driver.displayName}`, exact: true })
        .waitFor();
      assert.equal(
        await driverPage
          .getByRole('button', {
            name: `Start driver shift: ${drivers[1].displayName}`,
            exact: true,
          })
          .count(),
        0,
      );
      assert.equal(await driverPage.getByRole('button', { name: /Incoming calls/ }).count(), 0);
    } finally {
      await driverPage.close();
    }
    report.checks.push(
      'Driver shifts: blank explicit bank parsed to2005 cents; lost real clock-in reply survived reload with same key/body and one revision; hub availability toggles, >=56px controls, confirmed close retains bank; driver login lands on self-only controls without caller data',
    );
    report.driverShiftIds = shifts;
  } finally {
    if (intercepted) await context.unroute(path);
    for (const id of shifts) {
      const shift = await getShift(id);
      if (shift.status === 'OPEN')
        await post('/driver-shifts/commands', {
          type: 'CLOSE',
          shiftId: id,
          expectedVersion: shift.version,
        });
    }
    for (const driver of drivers) await post(`/staff/${driver.id}/deactivate`, {}, 204);
    report.driverCleanup =
      'Synthetic shifts closed and fixture driver accounts deactivated; bank/event history retained, no cash moved';
  }
}
