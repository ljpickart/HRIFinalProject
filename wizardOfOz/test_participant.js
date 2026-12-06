// Automated check of the participant page and take-over logging.
// No robot or browser needed. From the repo root, after `npm install`:
//
//   node wizardOfOz/test_participant.js
//
// It starts its own copy of the server on a spare port with a temporary log folder,
// plays the wizard page (its robot chat and trial controls), the participant page and a
// fake robot, and prints PASS or FAIL for each check.

const { spawn } = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { performance } = require('perf_hooks');
const WebSocket = require('ws');

const PORT = 18000 + Math.floor(Math.random() * 1000);
const LOG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'hri-participant-test-'));
const results = [];

function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function httpGet(urlPath) {
  return new Promise((resolve) => {
    http
      .get({ host: '127.0.0.1', port: PORT, path: urlPath }, (response) => {
        let body = '';
        response.on('data', (chunk) => { body += chunk; });
        response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body }));
      })
      .on('error', () => resolve({ status: 0, headers: {}, body: '' }));
  });
}

const httpStatus = async (urlPath) => (await httpGet(urlPath)).status;

class Client {
  constructor(query) {
    this.query = query;
    this.messages = [];
  }

  open() {
    return new Promise((resolve, reject) => {
      this.socket = new WebSocket(`ws://127.0.0.1:${PORT}/${this.query}`);
      this.socket.on('message', (data) => {
        const text = data.toString();
        let message = text;
        try {
          message = JSON.parse(text);
        } catch {
          // Plain text (what the robot receives).
        }
        this.messages.push({ at: performance.now(), message });
      });
      this.socket.once('open', resolve);
      this.socket.once('error', reject);
    });
  }

  send(message) {
    this.socket.send(typeof message === 'string' ? message : JSON.stringify(message));
  }

  mark() {
    return this.messages.length;
  }

  since(index) {
    return this.messages.slice(index).map((entry) => entry.message);
  }

  async waitFor(predicate, from = 0, timeout = 2000) {
    const deadline = performance.now() + timeout;
    while (performance.now() < deadline) {
      for (let i = from; i < this.messages.length; i += 1) {
        if (predicate(this.messages[i].message)) {
          return this.messages[i];
        }
      }
      await sleep(10);
    }
    return null;
  }

  close() {
    return new Promise((resolve) => {
      this.socket.once('close', resolve);
      this.socket.close();
    });
  }
}

const mentions = (messages, text) => messages.some((message) => JSON.stringify(message).includes(text));

function readLog() {
  const files = fs.readdirSync(LOG_DIR).filter((file) => file.endsWith('.csv'));
  if (files.length !== 1) {
    return { files, rows: [] };
  }
  const lines = fs.readFileSync(path.join(LOG_DIR, files[0]), 'utf8').trim().split(/\r?\n/);
  const header = lines[0].split(',');
  // Values in this test never contain commas, so a plain split is enough here.
  const rows = lines.slice(1).map((line) => {
    const cells = line.split(',');
    return Object.fromEntries(header.map((name, i) => [name, cells[i]]));
  });
  return { files, rows };
}

async function main() {
  const server = spawn(process.execPath, [path.join(__dirname, 'index.js')], {
    env: { ...process.env, PORT: String(PORT), LOG_DIR },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverOutput = '';
  server.stdout.on('data', (chunk) => { serverOutput += chunk; });
  server.stderr.on('data', (chunk) => { serverOutput += chunk; });

  try {
    let up = false;
    for (let attempt = 0; attempt < 100 && !up; attempt += 1) {
      up = (await httpStatus('/participant')) === 200;
      if (!up) {
        await sleep(100);
      }
    }
    check('server starts and serves the participant page', up);
    if (!up) {
      throw new Error(`server did not start:\n${serverOutput}`);
    }
    const wizardPage = await httpGet('/');
    check('the wizard page is served at /', wizardPage.status === 200);
    check('it has the robot chat and the trial controls in one page',
      ['id="messageInput"', '?dashboard=true', 'id="start"', 'data-state="STUCK"', 'id="progress"', '?role=control']
        .every((part) => wizardPage.body.includes(part)));
    const oldControl = await httpGet('/control');
    check('/control now redirects to the wizard page', oldControl.status === 302 && oldControl.headers.location === '/');
    check('unknown pages still return 404', (await httpStatus('/nope')) === 404);

    const control = new Client('?role=control');
    let participant = new Client('?role=participant');
    const robot = new Client('');
    const dashboard = new Client('?dashboard=true');
    for (const client of [control, participant, robot, dashboard]) {
      await client.open();
    }
    await sleep(200);

    // The wizard page shows whether a robot is connected.
    check('the wizard page is told a robot is connected',
      await dashboard.waitFor((m) => m.type === 'robots' && m.count === 1));
    let w0 = dashboard.mark();
    const robot2 = new Client('');
    await robot2.open();
    const twoRobots = await dashboard.waitFor((m) => m.type === 'robots' && m.count === 2, w0);
    w0 = dashboard.mark();
    await robot2.close();
    check('...and when robots connect and disconnect',
      twoRobots && await dashboard.waitFor((m) => m.type === 'robots' && m.count === 1, w0));

    // 1. The robot chat (Logan's connection) works as before, and none of it reaches the participant page.
    let p0 = participant.mark();
    let r0 = robot.mark();
    const d0 = dashboard.mark();
    dashboard.send({ text: 'hello robot' });
    check('a typed line still reaches the robot', await robot.waitFor((m) => m === 'hello robot', r0));
    check('a typed line is still echoed on the wizard page',
      await dashboard.waitFor((m) => m.direction === 'sent' && m.text === 'hello robot', d0));
    robot.send('I heard you');
    check('a robot transcript still reaches the wizard page',
      await dashboard.waitFor((m) => m.direction === 'received' && m.text === 'I heard you', d0));
    await sleep(200);
    check('the participant page never receives typed lines or transcripts',
      !mentions(participant.since(p0), 'hello robot') && !mentions(participant.since(p0), 'I heard you'));
    check('the trial-control connection never receives the robot chat',
      !mentions(control.since(0), 'hello robot') && !mentions(control.since(0), 'I heard you'));

    // 2. Participant ID and condition.
    p0 = participant.mark();
    control.send({ cmd: 'set_participant', value: 'P99' });
    control.send({ cmd: 'set_condition', value: 'detailed' });
    check('the participant page gets the condition',
      await participant.waitFor((m) => m.type === 'snapshot' && m.condition === 'detailed', p0));
    check('the participant page is never sent the participant ID', !mentions(participant.since(0), 'P99'));
    control.send({ cmd: 'set_condition', value: 'fancy' });
    check('an unknown condition is refused', await control.waitFor((m) => m.type === 'error' && m.message.includes('fancy')));

    // 3. A trial: start, state, progress.
    p0 = participant.mark();
    control.send({ cmd: 'start_trial' });
    const started = await participant.waitFor((m) => m.type === 'snapshot' && m.trial && m.trial.active, p0);
    check('the participant page gets the trial start',
      started && started.message.trial.state === 'THINKING' && started.message.trial.elapsedMs < 200);
    if (!started) {
      throw new Error('trial did not start');
    }
    const seq = started.message.trial.seq;
    const startedAt = started.at;

    p0 = participant.mark();
    control.send({ cmd: 'set_state', value: 'CONVERGING' });
    control.send({ cmd: 'set_progress', value: 55 });
    check('a state change reaches the participant page',
      await participant.waitFor((m) => m.type === 'snapshot' && m.trial && m.trial.state === 'CONVERGING', p0));
    check('a progress change reaches the participant page',
      await participant.waitFor((m) => m.type === 'snapshot' && m.trial && m.trial.progress === 55, p0));

    // 4. The participant page cannot drive anything.
    r0 = robot.mark();
    participant.send({ text: 'spoofed robot line' });
    participant.send({ cmd: 'set_condition', value: 'none' });
    participant.send('not json');
    await sleep(300);
    check('the participant page cannot make the robot speak', robot.since(r0).length === 0);
    const latestStatus = [...control.messages].reverse().find((entry) => entry.message.type === 'status');
    check('the participant page cannot change the condition', latestStatus && latestStatus.message.condition === 'detailed');

    // 5. Take over 1.5 s into the trial: the trial ends there and the next one starts by itself.
    await sleep(Math.max(0, 1500 - (performance.now() - startedAt)));
    const clientElapsedMs = Math.round(performance.now() - startedAt);
    const c1 = control.mark();
    p0 = participant.mark();
    w0 = dashboard.mark();
    const takeoverSentAt = performance.now();
    participant.send({ type: 'takeover', trialSeq: seq, clientElapsedMs });
    const alert = await control.waitFor((m) => m.type === 'status' && m.trial && m.trial.takeover, c1);
    check('the take-over reaches the wizard page', alert);
    if (alert) {
      const { takeover } = alert.message.trial;
      check('the screen time is recorded as the page measured it', takeover.clientElapsedMs === clientElapsedMs,
        `${takeover.clientElapsedMs} ms`);
      check('the server clock agrees within 100 ms', Math.abs(takeover.serverElapsedMs - clientElapsedMs) <= 100,
        `server ${takeover.serverElapsedMs} ms, screen ${clientElapsedMs} ms`);
      check('the take-over ends the trial and queues the next one',
        !alert.message.trial.active && alert.message.trial.endReason === 'takeover' && alert.message.nextTrialPending);
    }
    check('the participant page is told the take-over landed',
      await participant.waitFor((m) => m.type === 'snapshot' && m.trial && m.trial.seq === seq && m.trial.takenOver, p0));
    check('the wizard page is told about the take-over',
      await dashboard.waitFor((m) => m.direction === 'window' && m.text.includes('took over trial 1'), w0));

    // A double press of the same trial is not a second take-over.
    participant.send({ type: 'takeover', trialSeq: seq, clientElapsedMs: clientElapsedMs + 300 });

    const next = await participant.waitFor(
      (m) => m.type === 'snapshot' && m.trial && m.trial.active && m.trial.seq > seq, p0, 3000);
    check('the next trial starts by itself after a take-over', next);
    if (!next) {
      throw new Error('the next trial did not start by itself');
    }
    const gap = Math.round(next.at - takeoverSentAt);
    check('it starts after the short confirmation gap, not at once', gap >= 900 && gap < 1600, `${gap} ms`);
    const seq2 = next.message.trial.seq;
    check('the new trial starts fresh: thinking, bar at 0, Take over ready',
      next.message.trial.state === 'THINKING' && next.message.trial.progress === 0 && !next.message.trial.takenOver);
    const autoStatus = await control.waitFor((m) => m.type === 'status' && m.trial && m.trial.seq === seq2, c1);
    check('the wizard page sees it as started by itself', autoStatus && autoStatus.message.trial.auto === true);

    // 6. A reloaded participant page resumes the running trial.
    await sleep(400);
    await participant.close();
    participant = new Client('?role=participant');
    await participant.open();
    const resumed = await participant.waitFor((m) => m.type === 'snapshot');
    const resumedTrial = resumed && resumed.message.trial;
    check('a reloaded participant page resumes the trial where it was',
      resumedTrial && resumedTrial.seq === seq2 && resumedTrial.active && resumedTrial.elapsedMs >= 400,
      resumedTrial ? `${resumedTrial.elapsedMs} ms elapsed` : 'no snapshot');

    // 7. A line typed on the wizard page while a trial runs is the robot's answer.
    const answerText = 'The answer is 75 dollars';
    p0 = participant.mark();
    r0 = robot.mark();
    w0 = dashboard.mark();
    const c2 = control.mark();
    const answerSentAt = performance.now();
    dashboard.send({ text: answerText });
    check('the answer still reaches the robot', await robot.waitFor((m) => m === answerText, r0));
    const answered = await participant.waitFor(
      (m) => m.type === 'snapshot' && m.trial && m.trial.seq === seq2 && !m.trial.active, p0);
    check('the window shows Answered, the bar fills to 100% and the trial ends',
      answered && answered.message.trial.state === 'ANSWERED' && answered.message.trial.progress === 100);
    check('the wizard page sees the trial answered',
      await control.waitFor((m) => m.type === 'status' && m.trial && m.trial.seq === seq2 && m.trial.endReason === 'answered', c2));
    check('the wizard page shows the sent line and the window change',
      await dashboard.waitFor((m) => m.direction === 'sent' && m.text === answerText, w0)
      && await dashboard.waitFor((m) => m.direction === 'window' && m.text.includes('Answered'), w0));
    const hold = await control.waitFor((m) => m.type === 'status' && m.trial && m.trial.seq === seq2 && m.nextTrialPending, c2);
    check('the wizard page gets a countdown to the next trial',
      hold && hold.message.nextTrialInMs > 2500 && hold.message.nextTrialInMs <= 3000,
      hold ? `${hold.message.nextTrialInMs} ms` : 'no status');
    // A press that arrives after the answer is ignored.
    participant.send({ type: 'takeover', trialSeq: seq2, clientElapsedMs: 9999 });
    const third = await participant.waitFor(
      (m) => m.type === 'snapshot' && m.trial && m.trial.active && m.trial.seq > seq2, p0, 5000);
    check('the next trial starts by itself after an answer', third);
    if (!third) {
      throw new Error('the next trial did not start by itself after the answer');
    }
    const holdMs = Math.round(third.at - answerSentAt);
    check('it starts once "Answered" has been on screen for about 3 s', holdMs >= 2900 && holdMs < 3600, `${holdMs} ms`);
    check('the participant page never receives the answer text', !mentions(participant.since(0), answerText));

    // 8. "stuck" typed on the wizard page, in the trial that just started by itself:
    //    the window shows "I'm stuck", the bar freezes, the robot says nothing.
    const seq3 = third.message.trial.seq;
    const startedAt3 = third.at;
    control.send({ cmd: 'set_progress', value: 40 });
    await participant.waitFor((m) => m.type === 'snapshot' && m.trial && m.trial.progress === 40, p0);
    p0 = participant.mark();
    r0 = robot.mark();
    w0 = dashboard.mark();
    const c3 = control.mark();
    dashboard.send({ text: 'Stuck' });
    const stuck = await participant.waitFor((m) => m.type === 'snapshot' && m.trial && m.trial.state === 'STUCK', p0);
    check('"stuck" makes the window show I\'m stuck, bar kept where it was',
      stuck && stuck.message.trial.active && stuck.message.trial.progress === 40);
    check('the wizard page confirms it', await dashboard.waitFor((m) => m.direction === 'window' && m.text.includes("I'm stuck"), w0));
    control.send({ cmd: 'set_progress', value: 80 });
    check('the progress slider is refused while stuck', await control.waitFor((m) => m.type === 'error' && m.message.includes('frozen'), c3));
    await sleep(300);
    check('the participant\'s bar stays frozen',
      !participant.since(p0).some((m) => m.type === 'snapshot' && m.trial && m.trial.progress !== 40));
    check('the robot never receives "stuck"', robot.since(r0).length === 0);
    check('"stuck" is not listed as a sent line', !dashboard.since(w0).some((m) => m.direction === 'sent'));

    // Take over during "I'm stuck", then End trial within the gap: nothing starts by itself.
    p0 = participant.mark();
    const c4 = control.mark();
    participant.send({ type: 'takeover', trialSeq: seq3, clientElapsedMs: Math.round(performance.now() - startedAt3) });
    await control.waitFor((m) => m.type === 'status' && m.trial && m.trial.seq === seq3 && m.trial.takeover, c4);
    control.send({ cmd: 'end_trial' });
    await sleep(1400);
    check('End trial right after a take-over stops the next trial from starting',
      !participant.since(p0).some((m) => m.type === 'snapshot' && m.trial && m.trial.seq > seq3));

    // 9. "stuck" with no trial running changes nothing and is not spoken.
    r0 = robot.mark();
    w0 = dashboard.mark();
    dashboard.send({ text: 'stuck' });
    check('"stuck" between trials is not spoken, and the wizard page says why',
      await dashboard.waitFor((m) => m.direction === 'window' && m.text.includes('No trial is running'), w0)
      && robot.since(r0).length === 0);

    // 10. A labelled trial, ended by the next start. That one is answered, and End trial
    //     while "Answered" is up stops the next trial from starting (end of a block).
    control.send({ cmd: 'start_trial', value: 'B2' });
    await sleep(400);
    p0 = participant.mark();
    control.send({ cmd: 'start_trial' });
    const fifth = await participant.waitFor(
      (m) => m.type === 'snapshot' && m.trial && m.trial.active && m.trial.id !== 'B2' && m.trial.seq > seq3, p0);
    if (!fifth) {
      throw new Error('trial 5 did not start');
    }
    const seq5 = fifth.message.trial.seq;
    dashboard.send({ text: 'Twelve' });
    await participant.waitFor((m) => m.type === 'snapshot' && m.trial && m.trial.seq === seq5 && m.trial.state === 'ANSWERED', p0);
    control.send({ cmd: 'end_trial' });
    await sleep(3400);
    check('End trial while "Answered" is up stops the next trial from starting',
      !participant.since(p0).some((m) => m.type === 'snapshot' && m.trial && m.trial.seq > seq5));

    // 11. The log file.
    const { files, rows } = readLog();
    check('exactly one log file was written', files.length === 1, files.join(', '));
    const takeovers = rows.filter((row) => row.event === 'takeover');
    check('one take-over row per take-over (the double press was ignored)',
      takeovers.length === 2 && takeovers[0].trial_id === '1' && takeovers[1].trial_id === '3', `${takeovers.length} rows`);
    if (takeovers[0]) {
      const row = takeovers[0];
      check('the take-over row has participant, condition and trial',
        row.participant_id === 'P99' && row.condition === 'detailed' && row.trial_id === '1');
      check('the take-over row has both elapsed times',
        Number(row.client_elapsed_ms) === clientElapsedMs && row.server_elapsed_ms !== '');
    }
    check('the double press is logged as ignored',
      rows.some((row) => row.event === 'takeover_ignored' && row.value === 'already taken over'));
    check('a press after the trial ended is logged as ignored',
      rows.some((row) => row.event === 'takeover_ignored' && row.trial_id === '2'));
    check('the taken-over trial ends as takeover',
      rows.some((row) => row.event === 'trial_end' && row.trial_id === '1' && row.value === 'takeover'));
    check('trials that start by themselves are logged as such',
      ['2', '3'].every((id) => rows.some((row) => row.event === 'trial_start' && row.trial_id === id && row.value === 'THINKING (auto)')));
    check('the answer is logged with its text',
      rows.some((row) => row.event === 'answer' && row.trial_id === '2' && row.value === answerText));
    check('the answered trial ends as answered',
      rows.some((row) => row.event === 'trial_end' && row.trial_id === '2' && row.value === 'answered'));
    check('"stuck" is logged as a state change',
      rows.some((row) => row.event === 'state' && row.trial_id === '3' && row.value === 'STUCK'));
    check('both stopped automatic starts are logged', rows.filter((row) => row.event === 'next_trial_cancelled').length === 2);
    check('a labelled trial keeps its label', rows.some((row) => row.event === 'trial_start' && row.trial_id === 'B2'));
    check('starting a new trial ends the old one', rows.some((row) => row.event === 'trial_end' && row.value === 'replaced'));
    for (const event of ['participant', 'condition', 'trial_start', 'state', 'progress', 'trial_end',
      'participant_screen_connected', 'participant_screen_disconnected']) {
      check(`the log has a ${event} row`, rows.some((row) => row.event === event));
    }

    for (const client of [control, participant, robot, dashboard]) {
      await client.close();
    }
  } catch (error) {
    check('the test run finished without errors', false, error.message);
  } finally {
    server.kill();
  }

  const failed = results.filter((result) => !result.ok).length;
  console.log(`\n${results.length - failed} of ${results.length} checks passed. Test log folder: ${LOG_DIR}`);
  process.exit(failed ? 1 : 0);
}

main();
