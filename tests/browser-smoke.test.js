'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
let chromium;
try { ({ chromium } = require('playwright')); } catch (_error) {
  // The regular Node test suite does not install browser tooling; the dedicated
  // browser workflow installs Playwright and runs this same test without skipping.
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(error => error ? reject(error) : resolve(port));
    });
  });
}

async function waitForHealth(url, child) {
  const until = Date.now() + 25000;
  while (Date.now() < until) {
    if (child.exitCode !== null) throw new Error('Game server exited before becoming healthy.');
    try {
      const response = await fetch(url + '/api/health');
      if (response.ok) {
        const body = await response.json();
        if (body.ok) return body;
      }
    } catch (_error) {}
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  throw new Error('Game server did not become healthy in 25 seconds.');
}

test('real browser plays the local bot startup and a complete four-player online deal', {
  timeout: 120000,
  skip: !chromium && 'Playwright is installed only in the dedicated browser workflow.'
}, async t => {
  const port = await freePort();
  const baseUrl = 'http://127.0.0.1:' + port;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'armenian-blot-browser-data-'));
  const musicDir = fs.mkdtempSync(path.join(os.tmpdir(), 'armenian-blot-browser-music-'));
  const artifactDir = path.join(__dirname, '..', 'test-artifacts');
  fs.mkdirSync(artifactDir, { recursive: true });
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    cwd: path.join(__dirname, '..'),
    env: {
      ...process.env,
      PORT: String(port),
      JWT_SECRET: 'browser-smoke-secret-long-enough-for-automated-tests-123',
      ADMIN_PASSWORD: 'browser-smoke-admin-password',
      AB_DATA_DIR: dataDir,
      AB_MUSIC_DIR: musicDir
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  let browser;
  const contexts = [];
  let stderr = '';

  try {
    await waitForHealth(baseUrl, child);
    browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });

    // Exercise the actual admin music upload page with a 2.9 MB file.
    const adminContext = await browser.newContext();
    contexts.push(adminContext);
    const adminPage = await adminContext.newPage();
    adminPage.on('pageerror', error => pageErrors.push('ADMIN: ' + error.stack));
    await adminPage.goto(baseUrl + '/admin/', { waitUntil: 'domcontentloaded' });
    await adminPage.locator('#password').fill('browser-smoke-admin-password');
    await adminPage.locator('#loginBtn').click();
    await adminPage.waitForFunction(
      () => !document.getElementById('dashboard').hidden,
      null,
      { timeout: 10000 }
    );
    await adminPage.locator('#track').setInputFiles({
      name: 'browser-smoke-2-9mb.mp3',
      mimeType: 'audio/mpeg',
      buffer: Buffer.alloc(Math.round(2.9 * 1024 * 1024), 0x41)
    });
    await adminPage.locator('#uploadForm button').click();
    await adminPage.waitForFunction(
      () => document.getElementById('uploadStatus').textContent === 'Музыка успешно загружена.',
      null,
      { timeout: 15000 }
    );
    await adminPage.waitForFunction(
      () => document.getElementById('tracks').textContent.includes('browser-smoke-2-9mb.mp3'),
      null,
      { timeout: 10000 }
    );

    // Local mode: the felt table must not be covered by the full-screen dialog.
    const localContext = await browser.newContext();
    contexts.push(localContext);
    const localPage = await localContext.newPage();
    await localPage.setViewportSize({ width: 886, height: 393 });
    const pageErrors = [];
    localPage.on('pageerror', error => pageErrors.push('LOCAL: ' + error.stack));
    const localResponse = await localPage.goto(baseUrl + '/game-local.html', { waitUntil: 'domcontentloaded' });


    try {
      await localPage.waitForFunction(() => document.querySelectorAll('#hand .card').length === 8, null, { timeout: 10000 });
    } catch (error) {
      const diagnostic = await localPage.evaluate(() => ({
        title: document.title,
        handCards: document.querySelectorAll('#hand .card').length,
        overlayClass: document.getElementById('overlay')?.className,
        status: document.getElementById('status')?.textContent,
        scripts: [...document.scripts].map(script => script.src)
      })).catch(e => ({ evaluateError: e.message }));
      throw new Error('Local browser startup failed. HTTP ' + localResponse.status() +
        '; page errors: ' + pageErrors.join(' | ') +
        '; diagnostic: ' + JSON.stringify(diagnostic) +
        '; original: ' + error.message);
    }
    assert.ok(await localPage.evaluate(() => !!window.ArmenianBlotLayoutEditor), 'Personal layout editor must load.');
    assert.equal(await localPage.locator('#layoutEditBtnLocal').count(), 1, 'Layout editor button must be visible.');
    await localPage.locator('#layoutEditBtnLocal').click();
    assert.equal(await localPage.locator('#ablLayoutPanel').isVisible(), true, 'Layout editor panel must open.');
    await localPage.locator('#ablTargetSelect').selectOption('seat1');
    await localPage.locator('#ablX').evaluate(el => { el.value='8'; el.dispatchEvent(new Event('input', {bubbles:true})); });
    for (const [id,value] of [['ablW','112'],['ablH','108'],['ablR','12'],['ablZ','14']]) {
      await localPage.locator('#'+id).evaluate((el,v) => { el.value=v;el.dispatchEvent(new Event('input',{bubbles:true})); },value);
    }
    const editorSizing = await localPage.locator('#seat1').evaluate(el => ({
      scale:el.style.scale,rotate:el.style.rotate,zIndex:el.style.zIndex
    }));
    assert.ok(editorSizing.scale.includes('1.12') && editorSizing.scale.includes('1.08'),
      'Width and height sliders must resize the selected element.');
    assert.equal(editorSizing.rotate,'12deg','Rotation slider must rotate the selected element.');
    assert.equal(editorSizing.zIndex,'14','Layer slider must change the selected element stacking order.');
    const editorX = await localPage.locator('#seat1').evaluate(el => el.style.translate);
    assert.ok(editorX.includes('8') && editorX.includes('vw'), 'Selected seat must move horizontally. Actual translate='+JSON.stringify(editorX)+'; readout='+await localPage.locator('#ablXValue').textContent()+'; selected='+await localPage.locator('#ablTargetSelect').inputValue()+'; pageErrors='+pageErrors.join(' | '));
    const seatBox = await localPage.locator('#seat1').boundingBox();
    await localPage.mouse.move(seatBox.x+seatBox.width/2,seatBox.y+seatBox.height/2);
    await localPage.mouse.down();
    await localPage.mouse.move(seatBox.x+seatBox.width/2+35,seatBox.y+seatBox.height/2+12);
    await localPage.mouse.up();
    const draggedSeat = await localPage.locator('#seat1').evaluate(el => el.style.translate);
    assert.notEqual(draggedSeat,editorX,'The selected player plaque must be draggable directly on the felt.');

    await localPage.locator('#ablReset').click();
    await localPage.locator('#ablDone').click();
    const landscapeLayout = await localPage.evaluate(() => {
      const rect = selector => {
        const el = document.querySelector(selector);
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { left:r.left, right:r.right, top:r.top, bottom:r.bottom, width:r.width, height:r.height };
      };
      return {
        width: innerWidth, height: innerHeight,
        header: rect('header'), table: rect('#table'), bottom: rect('#bottom'),
        p0: rect('#seat0'), p1: rect('#seat1'), p2: rect('#seat2'), p3: rect('#seat3'), trick: rect('#trick'),
        cards: [...document.querySelectorAll('#hand .card')].map(el => {
          const r=el.getBoundingClientRect();
          return {left:r.left,right:r.right,top:r.top,bottom:r.bottom,width:r.width,height:r.height};
        })
      };
    });
    assert.ok(landscapeLayout.table.top >= landscapeLayout.header.bottom - 1,
      'Landscape table must begin below the header.');
    assert.ok(landscapeLayout.table.bottom <= landscapeLayout.bottom.top + 1,
      'Landscape table must not overlap the player hand and controls.');
    assert.ok(landscapeLayout.bottom.bottom <= landscapeLayout.height + 1,
      'Landscape hand and controls must remain inside the viewport.');
    assert.equal(landscapeLayout.cards.length, 8,
      'All eight cards must be present in landscape mode.');
    assert.ok(landscapeLayout.cards.every(card =>
      card.left >= -1 && card.right <= landscapeLayout.width + 1 &&
      card.top >= landscapeLayout.bottom.top - 1 &&
      card.bottom <= landscapeLayout.bottom.bottom + 1
    ), 'All eight hand cards must remain visible inside the bottom game area.');
    assert.ok(landscapeLayout.p1.right <= landscapeLayout.trick.left + 1,
      'The left opponent seat must not cover the center play area.');
    assert.ok(landscapeLayout.p3.left >= landscapeLayout.trick.right - 1,
      'The right opponent seat must not cover the center play area.');

    const localSeatLayout = await localPage.evaluate(() => ({
      leftName: getComputedStyle(document.querySelector('#seat1 b')).writingMode,
      leftCount: getComputedStyle(document.querySelector('#seat1 small')).writingMode,
      rightName: getComputedStyle(document.querySelector('#seat3 b')).writingMode,
      rightCount: getComputedStyle(document.querySelector('#seat3 small')).writingMode,
      topName: getComputedStyle(document.querySelector('#seat2 b')).writingMode,
      ownName: getComputedStyle(document.querySelector('#seat0 b')).writingMode
    }));
    assert.equal(localSeatLayout.leftName, 'vertical-rl', 'The left bot name must be vertical.');
    assert.equal(localSeatLayout.leftCount, 'vertical-rl', 'The left bot labels must be vertical.');
    assert.equal(localSeatLayout.rightName, 'vertical-rl', 'The right bot name must be vertical.');
    assert.equal(localSeatLayout.rightCount, 'vertical-rl', 'The right bot labels must be vertical.');
    assert.equal(localSeatLayout.topName, 'horizontal-tb', 'The top bot name must remain horizontal.');
    assert.equal(localSeatLayout.ownName, 'horizontal-tb', 'The local player name must remain horizontal.');
    assert.ok(landscapeLayout.p1.right <= landscapeLayout.table.left + landscapeLayout.table.width * .17 + 1,
      'The left bot badge must sit outside the reduced oval.');
    assert.ok(landscapeLayout.p3.left >= landscapeLayout.table.right - landscapeLayout.table.width * .17 - 1,
      'The right bot badge must sit outside the reduced oval.');
    assert.ok(landscapeLayout.p2.bottom <= landscapeLayout.table.top + landscapeLayout.table.height * .21 + 1,
      'The top bot badge must sit above the felt.');
    assert.ok(landscapeLayout.p0.top >= landscapeLayout.table.bottom - landscapeLayout.table.height * .22 - 1,
      'The local player badge must sit below the felt.');
    assert.match(await localPage.locator('#overlay').getAttribute('class'), /\bhidden\b/,
      'The local game overlay must be hidden on first load.');
    await localPage.waitForFunction(
      () => !document.getElementById('auctionPanel').classList.contains('hidden'),
      null,
      { timeout: 15000 }
    );
    const bazaarLayout = await localPage.evaluate(() => {
      const rect = selector => {
        const r = document.querySelector(selector).getBoundingClientRect();
        return { top:r.top, bottom:r.bottom, left:r.left, right:r.right };
      };
      return {
        auction: rect('#auctionPanel'),
        northSeat: rect('#seat2'),
        southSeat: rect('#seat0'),
        leftSeat: rect('#seat1'),
        rightSeat: rect('#seat3'),
        headerScoreDisplay: getComputedStyle(document.getElementById('score')).display,
        roundCloudDisplay: getComputedStyle(document.getElementById('roundCloud')).display
      };
    });
    const overlaps = (a,b) => a.left < b.right && a.right > b.left &&
      a.top < b.bottom && a.bottom > b.top;
    assert.ok(bazaarLayout.auction.top >= bazaarLayout.northSeat.bottom + 4,
      'The bazaar selector must sit below, not over, the north player plaque.');
    assert.ok(bazaarLayout.auction.bottom <= bazaarLayout.southSeat.top - 4,
      'The bazaar selector must not cover the south player plaque.');
    assert.equal(overlaps(bazaarLayout.auction,bazaarLayout.leftSeat), false,
      'The bazaar selector must not cover the left player plaque.');
    assert.equal(overlaps(bazaarLayout.auction,bazaarLayout.rightSeat), false,
      'The bazaar selector must not cover the right player plaque.');
    assert.equal(bazaarLayout.headerScoreDisplay, 'none',
      'Landscape local mode must not duplicate the score cloud in the title bar.');
    assert.notEqual(bazaarLayout.roundCloudDisplay, 'none',
      'The live round score cloud must remain visible.');
    assert.equal(await localPage.locator('#hand .card').count(), 8,
      'The human player must see all eight dealt cards.');
    assert.equal(await localPage.locator('#hand .card-face-svg').count(), 8,
      'All local cards must use the classic illustrated SVG card faces.');
    assert.equal(await localPage.locator('#hand .card-face-svg use').count(), 8,
      'Every local card must reference the shared card sprite.');
    const localCardAppearance = await localPage.locator('#hand .card-face-svg').first().evaluate(svg => ({
      filter: getComputedStyle(svg).filter,
      cardOpacity: getComputedStyle(svg.closest('.card')).opacity
    }));
    assert.match(localCardAppearance.filter, /brightness\(1\.18\)/,
      'Local card artwork must be brighter and easier to read.');
    assert.equal(localCardAppearance.cardOpacity, '1',
      'Cards must not be darkened merely because they are not currently playable.');
    assert.equal(await localPage.locator('#overlay').isVisible(), false,
      'No intro overlay may block the local game table.');
    await localPage.screenshot({ path: path.join(artifactDir, 'local-bot-table.png'), fullPage: true });

    // The local bot table must also remain playable on a portrait phone.
    await localPage.setViewportSize({ width: 393, height: 852 });
    await localPage.waitForTimeout(150);
    const portraitBotLayout = await localPage.evaluate(() => {
      const rect = element => {
        const r = element.getBoundingClientRect();
        return {left:r.left,right:r.right,top:r.top,bottom:r.bottom,width:r.width,height:r.height};
      };
      return {
        table: rect(document.querySelector('#table')),
        bottom: rect(document.querySelector('#bottom')),
        auction: rect(document.querySelector('#auctionPanel')),
        northSeat: rect(document.querySelector('#seat2')),
        southSeat: rect(document.querySelector('#seat0')),
        leftSeat: rect(document.querySelector('#seat1')),
        rightSeat: rect(document.querySelector('#seat3')),
        cards: [...document.querySelectorAll('#hand .card')].map(rect),
        overlayVisible: !document.getElementById('overlay').classList.contains('hidden')
      };
    });
    assert.equal(portraitBotLayout.cards.length, 8,
      'Portrait bot mode must retain all eight cards.');
    assert.equal(portraitBotLayout.overlayVisible, false,
      'Portrait bot mode must not be blocked by a modal overlay.');
    assert.ok(portraitBotLayout.table.width > 0 && portraitBotLayout.table.height > 0,
      'Portrait bot mode must render the table surface.');
    assert.ok(portraitBotLayout.auction.left >= 1 && portraitBotLayout.auction.right <= 392,
      'Portrait auction controls must remain inside the phone width.');
    assert.ok(portraitBotLayout.auction.top >= portraitBotLayout.northSeat.bottom + 4,
      'Portrait auction controls must not cover the north player plaque.');
    assert.ok(portraitBotLayout.auction.bottom <= portraitBotLayout.southSeat.top - 4,
      'Portrait auction controls must not cover the south player plaque.');
    assert.equal(overlaps(portraitBotLayout.auction,portraitBotLayout.leftSeat), false,
      'Portrait auction controls must not cover the left player plaque.');
    assert.equal(overlaps(portraitBotLayout.auction,portraitBotLayout.rightSeat), false,
      'Portrait auction controls must not cover the right player plaque.');
    assert.ok(portraitBotLayout.cards.every(card =>
      card.left >= -1 && card.right <= 394 &&
      card.top >= portraitBotLayout.bottom.top - 1 &&
      card.bottom <= portraitBotLayout.bottom.bottom + 1
    ), 'All eight cards must remain visible in the portrait hand area.');
    await localPage.screenshot({ path: path.join(artifactDir, 'local-bot-table-portrait.png'), fullPage: true });
    await localPage.setViewportSize({ width: 886, height: 393 });

    // Keep bot decisions quick in the test; production timing is unchanged.
    await localPage.evaluate(() => { delay = 60; });

    // Play one complete local deal against the three built-in bots.
    await localPage.waitForFunction(
      () => !document.getElementById('auctionPanel').classList.contains('hidden'),
      null,
      { timeout: 15000 }
    );
    const handleLocalOverlay = async () => {
      if (!(await localPage.locator('#overlay').isVisible())) return false;
      // The auction can finish on a bot action between a visibility check and
      // the next click. Always resolve a visible game decision before acting.
      for (const selector of ['#declineDecl', '#skipContra', '#sayContra', '#skipRecontra', '#sayRecontra']) {
        const choice = localPage.locator(selector);
        if (await choice.isVisible()) {
          await choice.click({ timeout: 5000 });
          return true;
        }
      }
      // The completed-deal dialog is handled by the normal finish check below.
      if (await localPage.locator('#next').isVisible() ||
          await localPage.locator('#again').isVisible()) return false;
      const dialogText = (await localPage.locator('#dialog').textContent())?.trim() || '(пустое окно)';
      throw new Error('Unexpected local game dialog blocked play: ' + dialogText);
    };

    let localBidPlaced = false;
    const localDeadline = Date.now() + 90000;
    while (Date.now() < localDeadline) {
      if (await handleLocalOverlay()) continue;

      if (await localPage.locator('#bidTrump').isVisible()) {
        const bidSelector = localBidPlaced ? '#bidPass' : '#bidTrump';
        try {
          await localPage.locator(bidSelector).click({ timeout: 1500 });
        } catch (error) {
          // If a bot closes the bazaar in the same moment, handle the newly
          // opened contra/recontra/declaration dialog and resume the loop.
          if (await handleLocalOverlay()) continue;
          throw error;
        }
        if (!localBidPlaced) localBidPlaced = true;
        continue;
      }

      const enabledLocalCards = localPage.locator('#hand .card:not(:disabled)');
      if (await enabledLocalCards.count()) {
        const before = await localPage.locator('#count0').textContent();
        await enabledLocalCards.first().click();
        if (await localPage.locator('#declineDecl').isVisible()) {
          await localPage.locator('#declineDecl').click();
          continue;
        }
        await localPage.waitForFunction(previous =>
          document.getElementById('count0').textContent !== previous ||
          document.getElementById('next') !== null ||
          document.getElementById('again') !== null,
        before, { timeout: 10000 });
        continue;
      }

      if (await localPage.locator('#next').isVisible() ||
          await localPage.locator('#again').isVisible()) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    const localFinished = await localPage.locator('#next').isVisible() ||
      await localPage.locator('#again').isVisible();
    if (!localFinished) {
      const diagnostic = await localPage.evaluate(() => ({
        status: document.getElementById('status')?.textContent,
        handCount: document.querySelectorAll('#hand .card').length,
        enabledCards: document.querySelectorAll('#hand .card:not(:disabled)').length,
        playerCards: document.getElementById('count0')?.textContent,
        auctionHidden: document.getElementById('auctionPanel')?.classList.contains('hidden'),
        auctionHtml: document.getElementById('auctionPanel')?.innerHTML,
        overlayVisible: !document.getElementById('overlay')?.classList.contains('hidden'),
        dialog: document.getElementById('dialog')?.textContent,
        seats: [...document.querySelectorAll('.seat')].map(el => ({ id: el.id, active: el.classList.contains('active'), count: el.querySelector('small')?.textContent })),
        trick: document.getElementById('trick')?.textContent
      }));
      throw new Error('The local bot game did not finish its deal: ' + JSON.stringify(diagnostic) +
        '; browser errors: ' + pageErrors.join(' | '));
    }
    assert.equal(await localPage.locator('#count0').textContent(), '0',
      'The human hand must be empty after the local deal.');
    assert.notEqual(await localPage.locator('#score').textContent(), '0 : 0',
      'The local deal must update the match score.');

    // Continue to a second local deal: the result dialog must close and the
    // next eight cards plus the bazaar controls must be visible to the player.
    await localPage.locator('#next').click();
    await localPage.waitForFunction(() =>
      document.getElementById('overlay').classList.contains('hidden') &&
      document.querySelectorAll('#hand .card').length === 8 &&
      phase === 'auction',
      null,
      { timeout: 10000 }
    );
    assert.equal(await localPage.locator('#overlay').isVisible(), false,
      'The old result dialog must not cover the second bot deal.');
    assert.equal(await localPage.locator('#hand .card').count(), 8,
      'The second local deal must distribute eight cards to the human player.');

    // Online mode: four isolated browser sessions register and use quick matchmaking.
    const onlinePages = [];
    for (let i = 0; i < 4; i++) {
      const context = await browser.newContext();
      contexts.push(context);
      const page = await context.newPage();
      await page.setViewportSize({ width: 886, height: 393 });
      page.on('pageerror', error => pageErrors.push('ONLINE: ' + error.stack));
      await page.goto(baseUrl + '/', { waitUntil: 'domcontentloaded' });
      await page.locator('#regTab').click();
      await page.locator('#username').fill('websmoke' + process.pid + '_' + i);
      await page.locator('#password').fill('browser-test-password-123');
      await page.locator('#authSubmit').click();
      await page.waitForFunction(
        () => document.getElementById('lobbyError').textContent.startsWith('Вы вошли как'),
        null,
        { timeout: 15000 }
      );
      onlinePages.push(page);
    }

    const onlineUsernames = Array.from({ length: 4 }, (_, i) => 'websmoke' + process.pid + '_' + i);

    // Reproduce the reported path: one browser creates a private invite-code
    // room and the other three enter that exact code (not quick matchmaking).
    await onlinePages[0].locator('#chooseTables').click();
    await onlinePages[0].locator('#create').click();
    await onlinePages[0].locator('#room').waitFor({ state: 'visible', timeout: 10000 });
    const inviteCode = (await onlinePages[0].locator('#code').textContent()).trim();
    assert.match(inviteCode, /^[A-Z0-9]{6}$/);

    for (const page of onlinePages.slice(1)) {
      await page.locator('#chooseTables').click();
      await page.locator('#roomCode').fill(inviteCode);
      await page.locator('#join').click();
    }

    for (const page of onlinePages) {
      await page.waitForFunction(() => {
        const panel = document.getElementById('gamePanel');
        const round = document.getElementById('gameRound').textContent;
        return !panel.classList.contains('hidden') &&
          round.includes('Базар') &&
          document.querySelectorAll('#playerHand .playingCard').length === 8 &&
          document.querySelectorAll('#gamePlayers .seat').length === 4;
      }, null, { timeout: 25000 });
    }


    // Online table must expose the same per-device layout editor.
    assert.ok(await onlinePages[0].evaluate(() => !!window.ArmenianBlotLayoutEditor?.isOnline),
      'The personal layout editor must load on the online game page.');
    await onlinePages[0].locator('#layoutEditBtnOnline').click();
    assert.equal(await onlinePages[0].locator('#ablLayoutPanel').isVisible(), true,
      'The online layout editor panel must open.');
    await onlinePages[0].locator('#ablTargetSelect').selectOption('felt');
    await onlinePages[0].locator('#ablX').evaluate(el => { el.value='-4'; el.dispatchEvent(new Event('input', {bubbles:true})); });
    const onlineFeltTranslate = await onlinePages[0].locator('#armenianFelt').evaluate(el => el.style.translate);
    assert.ok(onlineFeltTranslate.includes('-4') && onlineFeltTranslate.includes('vw'),
      'The online felt layer must move with the layout editor.');
    await onlinePages[0].locator('#ablReset').click();
    await onlinePages[0].locator('#ablDone').click();

    const roomCodes = await Promise.all(onlinePages.map(page => page.locator('#gameCode').textContent()));
    assert.ok(roomCodes.every(code => code && code === roomCodes[0]),
      'All four browsers must reach the same active online table.');
    assert.equal(new Set(roomCodes).size, 1);

    // Capture the actual online felt before later assertions can fail.
    await onlinePages[0].screenshot({ path: path.join(artifactDir, 'online-table-initial.png'), fullPage: true });

    // Verify the online table's landscape composition, not just that the
    // players and cards exist. The own badge must not sit on the card fan.
    for (const page of onlinePages) {
      const layout = await page.evaluate(() => {
        const box = selector => {
          const element = document.querySelector(selector);
          if (!element) return null;
          const r = element.getBoundingClientRect();
          return {left:r.left,right:r.right,top:r.top,bottom:r.bottom,width:r.width,height:r.height};
        };
        return {
          felt: box('#armenianFelt'),
          own: box('#gamePlayers .seat.p0'),
          left: box('#gamePlayers .seat.p1'),
          top: box('#gamePlayers .seat.p2'),
          right: box('#gamePlayers .seat.p3'),
          trick: box('#gameTrick'),
          firstCard: box('#playerHand .playingCard:first-child'),
          lastCard: box('#playerHand .playingCard:last-child'),
          viewportHeight: window.innerHeight,
          hand: box('#playerHand'),
          score: box('#gameScoreRow')
        };
      });
      assert.ok(layout.felt && layout.felt.width > 0 && layout.felt.height > 0,
        'The Armenian oval felt must be visibly rendered in the online table.');
      assert.ok(layout.felt.height / layout.felt.width >= 0.24,
        'The Armenian oval must have enough height to read as a broad playing table, not a thin strip. Actual ratio: ' + (layout.felt.height / layout.felt.width).toFixed(3));
      const feltStyle = await page.locator('#armenianFelt').evaluate(element => ({
        background: getComputedStyle(element).backgroundImage,
        position: getComputedStyle(element).position,
        radius: getComputedStyle(element).borderTopLeftRadius
      }));
      assert.equal(feltStyle.position, 'absolute', 'The felt must be a separate table layer.');
      assert.match(feltStyle.background, /repeating-conic-gradient/,
        'The online table must show the burgundy-and-gold Armenian carpet pattern.');
      const overlaps = (a,b) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
      assert.equal([layout.own,layout.left,layout.top,layout.right].some(seat => overlaps(seat,layout.felt)), false,
        'All four player nameplates must sit outside the oval felt, not on the table.');
      assert.ok(layout.own && layout.left && layout.top && layout.right && layout.trick && layout.firstCard,
        'All four online player seats, trick area and hand cards must have visible layout boxes.');
      assert.ok(layout.lastCard && layout.lastCard.bottom <= layout.viewportHeight - 2,
        'The full card fan must remain inside the visible phone/landscape viewport. Last card bottom: ' + layout.lastCard?.bottom + ', viewport: ' + layout.viewportHeight);
      const seatTextModes = await page.evaluate(() => {
        const mode = selector => {
          const element = document.querySelector(selector);
          return element ? getComputedStyle(element).writingMode : null;
        };
        return {
          leftName: mode('#gamePlayers .seat.p1 strong'),
          leftMeta: mode('#gamePlayers .seat.p1 small'),
          rightName: mode('#gamePlayers .seat.p3 strong'),
          rightMeta: mode('#gamePlayers .seat.p3 small'),
          topName: mode('#gamePlayers .seat.p2 strong'),
          ownName: mode('#gamePlayers .seat.p0 strong')
        };
      });
      assert.equal(seatTextModes.leftName, 'vertical-rl',
        'The left opponent name must be vertical.');
      assert.equal(seatTextModes.leftMeta, 'vertical-rl',
        'The left opponent labels must be vertical.');
      assert.equal(seatTextModes.rightName, 'vertical-rl',
        'The right opponent name must be vertical.');
      assert.equal(seatTextModes.rightMeta, 'vertical-rl',
        'The right opponent labels must be vertical.');
      assert.equal(seatTextModes.topName, 'horizontal-tb',
        'The top opponent name must remain horizontal.');
      assert.equal(seatTextModes.ownName, 'horizontal-tb',
        'The local player name must remain horizontal.');
      const ownClearOfHand = layout.own.right <= layout.firstCard.left ||
        layout.own.left >= layout.firstCard.right ||
        layout.own.bottom <= layout.firstCard.top ||
        layout.own.top >= layout.firstCard.bottom;
      assert.ok(ownClearOfHand,
        'The own player badge must not overlap the fan of cards.');
      assert.ok(layout.left.bottom < layout.own.top,
        'The left opponent and own player badge must not overlap. Layout: ' + JSON.stringify(layout));
      assert.ok(layout.left.right < layout.trick.left,
        'The left opponent must not cover the trick.');
      assert.ok(layout.right.left > layout.trick.right,
        'The right opponent must not cover the trick.');
      assert.ok(layout.score.bottom < layout.top.top + 1,
        'The score bar must remain above the top player badge. Layout: ' + JSON.stringify(layout));

      // Portrait phone layout: the live points cloud must remain visible below
      // the title, not cover the title or the cards.
      await page.setViewportSize({ width: 393, height: 852 });
      const portraitCloud = await page.evaluate(() => {
        const rect = selector => {
          const element = document.querySelector(selector);
          if (!element) return null;
          const r = element.getBoundingClientRect();
          return {left:r.left,right:r.right,top:r.top,bottom:r.bottom,width:r.width,height:r.height};
        };
        return {
          title: rect('#gamePanel > .row:first-child'),
          cloud: rect('#livePointsCloud'),
          hand: rect('#playerHand'),
          cloudDisplay: getComputedStyle(document.getElementById('livePointsCloud')).display
        };
      });
      assert.ok(portraitCloud.title && portraitCloud.cloud && portraitCloud.hand,
        'Portrait mode must show the title, live points cloud and hand.');
      assert.notEqual(portraitCloud.cloudDisplay, 'none',
        'The live points cloud must remain visible on portrait phones.');
      assert.ok(portraitCloud.cloud.top >= portraitCloud.title.bottom - 1,
        'The live points cloud must not cover the title in portrait mode.');
      assert.ok(portraitCloud.cloud.bottom < portraitCloud.hand.top,
        'The live points cloud must stay clear of the player hand in portrait mode.');
      const portraitSeats = await page.evaluate(() => {
        const box = selector => { const r=document.querySelector(selector).getBoundingClientRect(); return {left:r.left,right:r.right,top:r.top,bottom:r.bottom}; };
        return {felt:box('#armenianFelt'),seats:['p0','p1','p2','p3'].map(seat=>box('#gamePlayers .seat.'+seat))};
      });
      assert.equal(portraitSeats.seats.some(seat => overlaps(seat,portraitSeats.felt)), false,
        'Portrait player nameplates must remain outside the oval felt.');
      await page.setViewportSize({ width: 886, height: 393 });
    }
    const visibleAuctionPanels = await Promise.all(onlinePages.map(page =>
      page.locator('#auctionControls').isVisible()
    ));
    assert.equal(visibleAuctionPanels.filter(Boolean).length, 1,
      'Only the player whose turn it is may see the auction controls.');
    await onlinePages[0].screenshot({ path: path.join(artifactDir, 'online-four-player-table.png'), fullPage: true });
    for (const page of onlinePages) {
      assert.equal(await page.locator('#playerHand .online-card-svg').count(), 8,
        'All online cards must use the classic illustrated SVG card faces.');
      assert.equal(await page.locator('#playerHand .online-card-svg use').count(), 8,
        'Every online card must reference the shared card sprite.');
    }

    // Exercise the browser controls: one player bids, the other three pass,
    // then the contract owner plays a card and every client sees the trick.
    async function activeAuctionPage() {
      const until = Date.now() + 15000;
      while (Date.now() < until) {
        for (const page of onlinePages) {
          if (await page.locator('#passButton').isVisible()) return page;
        }
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      throw new Error('No browser displayed the auction controls for the player whose turn it is.');
    }

    const bidderPage = await activeAuctionPage();
    await bidderPage.locator('#bidButton').click();
    const bidderIndex = onlinePages.indexOf(bidderPage);
    const bidderUsername = onlineUsernames[bidderIndex];
    for (const page of onlinePages) {
      await page.waitForFunction(() => !document.getElementById('trumpIndicator').classList.contains('hidden'), null, { timeout: 10000 });
      assert.equal(await page.locator('#trumpSuitSymbol').textContent(), '♠',
        'The declared spade trump must be shown with its large symbol for every player.');
      assert.equal(await page.locator('#trumpDetail').textContent(), 'ПИКИ',
        'The trump suit must have a clear text label.');
      assert.equal(await page.locator('#trumpCaller').textContent(), 'Объявил: ' + bidderUsername + ' · контракт 8',
        'Every player must see the name of the player who declared trump.');
      assert.equal(await page.locator('#gamePlayers .called-trump').count(), 1,
        'The player who declared trump must be highlighted at the table.');
    }
    // Wait for the old turn's controls to disappear before looking for the next
    // player; otherwise a just-rendered stale control can be selected in the race.
    await bidderPage.waitForFunction(
      () => document.getElementById('auctionControls').classList.contains('hidden'),
      null,
      { timeout: 10000 }
    );
    let capotControlsScreenshotTaken = false;
    for (let pass = 0; pass < 3; pass++) {
      const page = await activeAuctionPage();
      if (!capotControlsScreenshotTaken && await page.locator('#capotControls').isVisible()) {
        await page.screenshot({ path: path.join(artifactDir, 'online-auction-capot-controls.png'), fullPage: true });
        capotControlsScreenshotTaken = true;
      }
      const controlsOverlap = await page.evaluate(() => {
        const pass = document.getElementById('passButton').getBoundingClientRect();
        const contra = document.getElementById('specialControls');
        if (!contra || getComputedStyle(contra).display === 'none') return false;
        const r = contra.getBoundingClientRect();
        return r.left < pass.right && r.right > pass.left && r.top < pass.bottom && r.bottom > pass.top;
      });
      assert.equal(controlsOverlap, false, 'Contra controls must not cover the bid/pass buttons.');
      await page.locator('#passButton').click();
      await page.waitForFunction(
        () => document.getElementById('auctionControls').classList.contains('hidden') ||
          !document.getElementById('gameRound').textContent.includes('Базар'),
        null,
        { timeout: 10000 }
      );
    }

    await bidderPage.waitForFunction(() =>
      document.getElementById('gameRound').textContent.includes('Розыгрыш') &&
      [...document.querySelectorAll('#playerHand .playingCard')].some(card => !card.disabled),
      null,
      { timeout: 15000 }
    );
    await bidderPage.locator('#playerHand .playingCard:not(:disabled)').first().click();
    for (const page of onlinePages) {
      assert.equal(await page.locator('#trumpIndicator').isVisible(), true,
        'The trump indicator must remain visible after play begins.');
      await page.waitForFunction(() =>
        [...document.querySelectorAll('#gameTrick .slot')].some((slot, index) =>
          slot.textContent !== 'Место ' + (index + 1)
        ),
        null,
        { timeout: 10000 }
      );
    }

    // Finish all eight tricks using the legal cards exposed by the real client.
    // Each move must reduce the total number of private cards across four clients.
    async function visibleCardTotal() {
      return (await Promise.all(onlinePages.map(page =>
        page.locator('#playerHand .playingCard').count()
      ))).reduce((sum, count) => sum + count, 0);
    }

    let remainingCards = await visibleCardTotal();
    assert.equal(remainingCards, 31, 'The first played card must be removed from its owner hand.');
    for (let move = 1; move < 32; move++) {
      let actingPage = null;
      const turnDeadline = Date.now() + 15000;
      while (Date.now() < turnDeadline && !actingPage) {
        for (const page of onlinePages) {
          if (await page.locator('#playerHand .playingCard:not(:disabled)').count()) {
            actingPage = page;
            break;
          }
        }
        if (!actingPage) await new Promise(resolve => setTimeout(resolve, 100));
      }
      assert.ok(actingPage, 'A player must receive an enabled legal card on move ' + (move + 1) + '.');
      await actingPage.locator('#playerHand .playingCard:not(:disabled)').first().click();
      const expectedRemaining = remainingCards - 1;
      const moveDeadline = Date.now() + 10000;
      while (Date.now() < moveDeadline && await visibleCardTotal() >= remainingCards) {
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      remainingCards = await visibleCardTotal();
      assert.equal(remainingCards, expectedRemaining,
        'Every card must be accepted exactly once; remaining after move ' + (move + 1) + '.');
    }

    for (const page of onlinePages) {
      await page.waitForFunction(() => {
        const round = document.getElementById('gameRound').textContent;
        return round.includes('Итог') || round.includes('Матч завершён');
      }, null, { timeout: 15000 });
      assert.equal(await page.locator('#playerHand .playingCard').count(), 0,
        'Each player hand must be empty after eight tricks.');
      assert.notEqual(await page.locator('#gameScore').textContent(), '0 : 0',
        'The completed deal must update the score.');
    }

    // Separately exercise the visible Quick Match button through four real browser pages.
    // The invite-code test above cannot stand in for this UI path.
    const quickPages = [];
    for (let i = 0; i < 4; i++) {
      const context = await browser.newContext();
      contexts.push(context);
      const page = await context.newPage();
      await page.setViewportSize({ width: 886, height: 393 });
      page.on('pageerror', error => pageErrors.push('QUICK MATCH: ' + error.stack));
      await page.goto(baseUrl + '/', { waitUntil: 'domcontentloaded' });
      await page.locator('#regTab').click();
      await page.locator('#username').fill('quickweb' + process.pid + '_' + i);
      await page.locator('#password').fill('browser-test-password-123');
      await page.locator('#authSubmit').click();
      await page.waitForFunction(
        () => document.getElementById('lobbyError').textContent.startsWith('Вы вошли как'),
        null,
        { timeout: 15000 }
      );
      quickPages.push(page);
    }
    for (const page of quickPages) await page.locator('#quick').click();
    for (const page of quickPages) {
      await page.waitForFunction(() => {
        const panel = document.getElementById('gamePanel');
        return !panel.classList.contains('hidden') &&
          document.getElementById('gameRound').textContent.includes('Базар') &&
          document.querySelectorAll('#playerHand .playingCard').length === 8 &&
          document.querySelectorAll('#gamePlayers .seat').length === 4;
      }, null, { timeout: 25000 });
    }
    const quickRoomCodes = await Promise.all(quickPages.map(page => page.locator('#gameCode').textContent()));
    assert.ok(quickRoomCodes.every(code => code && code === quickRoomCodes[0]),
      'All four browsers clicking Quick Match must reach the same automatically started table.');
    assert.equal(new Set(quickRoomCodes).size, 1);
    await quickPages[0].screenshot({
      path: path.join(artifactDir, 'online-quick-match-four-player-table.png'),
      fullPage: true
    });

    assert.deepEqual(pageErrors, [], 'The game pages must not throw uncaught browser JavaScript errors.');
  } catch (error) {
    if (stderr) error.message += '\nServer stderr:\n' + stderr;
    throw error;
  } finally {
    for (const context of contexts) await context.close().catch(() => {});
    if (browser) await browser.close().catch(() => {});
    child.kill('SIGTERM');
    await new Promise(resolve => {
      if (child.exitCode !== null) return resolve();
      const timer = setTimeout(() => { child.kill('SIGKILL'); resolve(); }, 3000);
      child.once('exit', () => { clearTimeout(timer); resolve(); });
    });
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(musicDir, { recursive: true, force: true });
  }
});
