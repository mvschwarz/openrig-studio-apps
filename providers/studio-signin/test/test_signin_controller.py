"""Fixture proof for the box sign-in controller, against INVENTED claude/codex CLIs.

Each test runs in its own temp home and its OWN tmux server (`tmux -L <unique>`, killed by name at the end), so nothing here
touches an existing tmux server, a real login, or any account. The fixture CLIs never log a code: claude-stdin.log counts
submissions by length only.

A code from attempt A pasted into attempt B or onto another box is refused; a second submission to a consumed or
expired attempt is refused; the reservation is still there afterwards as a code-free receipt. Run: python3 -m unittest -v
"""
import hashlib, http.server, json, os, secrets, shutil, subprocess, sys, tempfile, threading, time, unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(HERE))
import signin_controller as BS  # noqa: E402
FAC = BS.FAC
BIN = HERE / 'fixtures' / 'bin'


class TokenServer(http.server.ThreadingHTTPServer):
    """A stand-in for auth.openai.com/oauth/token on loopback (no test ever reaches OpenAI): a refresh token the fake `codex logout`
    revoked (FIXTURE_HOME/codex-revoked.txt) answers 401 refresh_token_invalidated; any other answers 200 with a
    NEW invented one (a rotation). token-server-mode 'down' answers 503. Every request is counted in self.seen."""
    def __init__(self, fx):
        self.fx, self.seen = fx, []
        class H(http.server.BaseHTTPRequestHandler):
            def log_message(self, *a): pass
            def do_POST(h):
                body = json.loads(h.rfile.read(int(h.headers.get('Content-Length') or 0)) or b'{}'); h.server.seen.append(body)
                mode = (fx / 'token-server-mode').read_text().strip() if (fx / 'token-server-mode').exists() else ''
                revoked = set((fx / 'codex-revoked.txt').read_text().split()) if (fx / 'codex-revoked.txt').exists() else set()
                if mode == 'down': code, out = 503, {'error': 'unavailable'}
                elif body.get('refresh_token') in revoked: code, out = 401, {'error': {'code': 'refresh_token_invalidated'}}
                else: code, out = 200, {'access_token': 'at-rot-' + secrets.token_hex(3), 'refresh_token': 'rt-rot-' + secrets.token_hex(3), 'id_token': ''}
                b = json.dumps(out).encode(); h.send_response(code); h.send_header('Content-Type', 'application/json'); h.send_header('Content-Length', str(len(b))); h.end_headers(); h.wfile.write(b)
        super().__init__(('127.0.0.1', 0), H)


class Case(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix='signin-test-'))
        self.sock = f'signin-test-{secrets.token_hex(4)}'
        self.fx = self.tmp / 'fixture'
        # The homes the box's agents use (bound explicitly), and different ones in the inherited environment, so a test sees
        # which the CLIs actually ran with.
        self.homes = {'agent_home': str(self.tmp / 'agent'), 'codex_home': str(self.tmp / 'agent' / '.codex'),
                      'claude_config_dir': str(self.tmp / 'agent' / '.claude')}
        # The agents' CODEX_HOME exists, as on a box where Codex has been used (a missing one reads as not signed in without running the CLI;
        # MissingCodexHome covers that case).
        Path(self.homes['codex_home']).mkdir(parents=True, exist_ok=True)
        self.fx.mkdir(parents=True, exist_ok=True)
        self.tokens = TokenServer(self.fx); threading.Thread(target=self.tokens.serve_forever, daemon=True).start()
        self.env = {**os.environ, 'FIXTURE_HOME': str(self.fx), 'FIXTURE_DEVICE_TIMEOUT': '20', 'HOME': str(self.tmp / 'decoy'),
                    'CODEX_HOME': str(self.tmp / 'decoy' / '.codex'), 'CLAUDE_CONFIG_DIR': str(self.tmp / 'decoy' / '.claude'),
                    'FIXTURE_CODEX_REFRESH': '1', 'SIGNIN_TEST_HOOKS': '1', 'SIGNIN_CODEX_TOKEN_URL': f'http://127.0.0.1:{self.tokens.server_address[1]}/oauth/token'}
        self.env.pop('TMUX', None)

    def tearDown(self):
        self.tokens.shutdown(); self.tokens.server_close()
        subprocess.run(['tmux', '-L', self.sock, 'kill-server'], capture_output=True)
        # tmux leaves its socket file behind: this test's own, by name.
        (Path(os.environ.get('TMUX_TMPDIR', '/tmp')) / f'tmux-{os.getuid()}' / self.sock).unlink(missing_ok=True)
        shutil.rmtree(self.tmp, ignore_errors=True)

    def box(self, name='box-a', socket=None, **env):
        e = {**self.env, **env}
        return BS.Box(self.tmp / name, name, socket=socket or self.sock, claude=str(BIN / 'claude'), codex=str(BIN / 'codex'), env=e, **self.homes)

    def seen(self):
        p = self.fx / 'seen.jsonl'
        return [json.loads(x) for x in p.read_text().splitlines()] if p.exists() else []

    def state_of(self, view): return FAC._url_state(view['link'])

    def auth_bytes(self): return (Path(self.homes['codex_home']) / 'auth.json').read_bytes()

    def submissions(self):
        p = self.fx / 'claude-stdin.log'
        return len(p.read_text().splitlines()) if p.exists() else 0

    def no_code_anywhere(self, box, code):
        for p in [box.handoff, *(box.home / 'signin-inbox').glob('*.json')]:
            self.assertNotIn(code, p.read_text(), f'{p.name} must never hold the code')
        self.assertNotIn(code, json.dumps(box.list()))

    def why(self, out, b, a):
        """For a command-line test that got a refusal: the answer, the attempt and _exit as this process sees them, and tmux's own words
        for the login's terminal ("no server running" and "can't find session" are different causes)."""
        rec = b._get(a['attemptId']) or {}
        r = subprocess.run(['tmux', '-L', self.sock, 'has-session', '-t', f"={rec.get('pane')}"], capture_output=True, text=True, env=self.env)
        return {'answer': out, 'attempt': rec.get('status'), 'exit': b._exit(rec.get('pane'), rec), 'tmux': (r.returncode, r.stderr.strip())}

    def receipt(self, box, aid):
        p = box.home / 'signin-inbox' / f'{aid}.json'
        r = json.loads(p.read_text())
        self.assertNotIn('code', r, 'a receipt is code-free')
        self.assertEqual(oct(p.stat().st_mode & 0o777), oct(FAC.RECEIPT_MODE))
        return r


class Claude(Case):
    def test_claude_signs_in_from_a_pasted_code_once(self):
        b = self.box()
        v = b.start('claude')
        self.assertEqual((v['status'], v['flow'], v['takesPastedCode']), ('waiting', 'browser-code-return', True))
        code = f'AUTHCODE#{self.state_of(v)}'
        r = b.submit(v['attemptId'], code)
        self.assertEqual(r['result'], 'received')
        self.assertEqual(r['attempt']['status'], 'verified'); self.assertEqual(r['attempt']['account'], 'owner@example.invalid')
        self.assertIsNone(r['attempt']['link'], 'a settled attempt no longer serves its link')
        self.assertEqual(self.submissions(), 1, 'typed into the login exactly once')
        self.assertEqual(self.receipt(b, v['attemptId'])['state'], 'consumed')
        self.no_code_anywhere(b, code)
        self.assertEqual(b.advance(v['attemptId'])['status'], 'verified'); self.assertEqual(self.submissions(), 1, 'no replay')

    def test_a_code_from_attempt_A_is_refused_by_attempt_B_and_by_another_box(self):
        a_box, other = self.box('box-a'), self.box('box-b')
        A = a_box.start('claude'); code_a = f'AUTHCODE#{self.state_of(A)}'
        B = other.start('claude')
        with self.assertRaises(FAC.Refused) as e: other.submit(B['attemptId'], code_a)
        self.assertEqual(e.exception.code, 409); self.assertIn('different sign-in', str(e.exception))
        self.assertFalse((other.home / 'signin-inbox' / f"{B['attemptId']}.json").exists(), 'nothing was stored on box B')
        # On the same box, a new attempt supersedes A; A's code is refused by the new attempt too.
        A2 = a_box.start('claude')
        with self.assertRaises(FAC.Refused) as e2: a_box.submit(A2['attemptId'], code_a)
        self.assertEqual(e2.exception.code, 409)
        self.assertEqual(next(x for x in a_box.list() if x['attemptId'] == A['attemptId'])['status'], 'superseded')
        with self.assertRaises(FAC.Refused): a_box.submit(A['attemptId'], code_a)   # the superseded attempt takes nothing
        self.assertEqual(self.submissions(), 0, 'no login was ever typed into')

    def test_a_second_submission_to_a_consumed_attempt_is_refused_and_the_receipt_stays(self):
        b = self.box(); v = b.start('claude'); code = f'AUTHCODE#{self.state_of(v)}'
        b.submit(v['attemptId'], code)
        with self.assertRaises(FAC.Refused) as e: b.submit(v['attemptId'], code)
        self.assertEqual(e.exception.code, 409)
        self.assertEqual(self.receipt(b, v['attemptId'])['state'], 'consumed'); self.assertEqual(self.submissions(), 1)

    def test_an_unclaimed_code_expires_into_a_receipt_and_the_attempt_fails_code_not_picked_up(self):
        t = [time.time()]; b = self.box(); b.clock = lambda: t[0]
        v = b.start('claude'); code = f'AUTHCODE#{self.state_of(v)}'
        # The code arrives but the controller never runs (a crash between the paste and advance()).
        FAC.AuthCode(clock=b.clock, handoff=b.handoff).submit({'attemptId': v['attemptId'], 'code': code})
        t[0] += FAC.EXPIRE_AFTER_S + 1
        self.assertEqual(b.sweep()['expired'], 1)
        self.assertEqual(self.receipt(b, v['attemptId'])['state'], 'expired')
        a = next(x for x in b.list() if x['attemptId'] == v['attemptId'])
        self.assertEqual((a['status'], a['reason']), ('failed', 'code_not_picked_up'))
        with self.assertRaises(FAC.Refused): b.submit(v['attemptId'], code)
        self.assertEqual(self.submissions(), 0); self.no_code_anywhere(b, code)

    def test_a_wrong_code_fails_code_rejected_once_and_is_never_replayed(self):
        b = self.box(); v = b.start('claude'); code = f'WRONGCODE#{self.state_of(v)}'
        r = b.submit(v['attemptId'], code)
        self.assertEqual((r['attempt']['status'], r['attempt']['reason']), ('failed', 'code_rejected'))
        b.advance(v['attemptId']); b.reconcile(v['attemptId'])
        self.assertEqual(self.submissions(), 1, 'one submission, however often the controller runs')

    def test_signed_in_as_another_account_is_reported_never_logged_out(self):
        b = self.box(FIXTURE_ACCOUNT='someone-else@example.invalid')
        v = b.start('claude', 'owner@example.invalid')
        r = b.submit(v['attemptId'], f'AUTHCODE#{self.state_of(v)}')['attempt']
        self.assertEqual((r['status'], r['reason'], r['account']), ('failed', 'signed_in_as_other_account', 'someone-else@example.invalid'))
        self.assertEqual(b._status('claude'), (False, None), "the wrong account's login ran in its own scratch: nothing was saved or replaced")
        self.assertEqual(b.accounts('claude'), [], 'and nothing was added')

    def test_an_unknown_status_stays_verifying_and_types_nothing(self):
        b = self.box(); v = b.start('claude')
        b._update(v['attemptId'], status='verifying', verifyingAt=BS._iso())
        b.bins['claude'] = str(self.tmp / 'missing-cli')
        self.assertEqual(b.reconcile(v['attemptId'])['status'], 'verifying')
        self.assertEqual(b.advance(v['attemptId'])['status'], 'verifying'); self.assertEqual(self.submissions(), 0)

    def test_a_login_that_never_shows_a_link_fails_login_process_ended(self):
        b = self.box(); b.bins['claude'] = '/usr/bin/true'
        v = b.start('claude')
        self.assertEqual((v['status'], v['reason']), ('failed', 'login_process_ended'))
        self.assertIs(v['expired'], False, 'a login that ended by itself is not an expired link')

    def test_the_view_never_serves_a_raw_reason(self):
        b = self.box(); v = b.start('claude')
        b._update(v['attemptId'], status='failed', failure={'reason': 'Traceback: secret stuff'})
        self.assertEqual(next(x for x in b.list() if x['attemptId'] == v['attemptId'])['reason'], 'failed')


class Completion(Case):
    """The verdict is THIS login's own result, never the box's pre-existing sign-in."""
    def signed_in_before(self, account='owner@example.invalid'):
        self.fx.mkdir(parents=True, exist_ok=True)
        d = Path(self.homes['claude_config_dir']); d.mkdir(parents=True, exist_ok=True)   # an existing sign-in, in the CLI's own files
        (d / '.claude.json').write_text(json.dumps({'oauthAccount': {'accountUuid': 'uuid-before', 'organizationUuid': 'org-invented', 'emailAddress': account}}))
        (d / '.credentials.json').write_text('{"claudeAiOauth": {"accessToken": "invented-before"}}')

    def test_CONTROL_old_matching_sign_in_never_verifies_a_running_login(self):
        self.signed_in_before(); b = self.box(); v = b.start('claude', 'owner@example.invalid')
        b._update(v['attemptId'], status='verifying', verifyingAt=BS._iso())       # e.g. a controller that crashed after step 2
        self.assertEqual(b.reconcile(v['attemptId'])['status'], 'verifying', 'the login is still running: not verified')
        self.assertTrue(b._alive(b._get(v['attemptId'])['pane']), 'its terminal is left alone')
        self.assertEqual(self.submissions(), 0)

    def test_CONTROL_old_other_sign_in_never_fails_a_running_login(self):
        self.signed_in_before('someone-else@example.invalid'); b = self.box(); v = b.start('claude', 'owner@example.invalid')
        b._update(v['attemptId'], status='verifying', verifyingAt=BS._iso())
        self.assertEqual(b.reconcile(v['attemptId'])['status'], 'verifying')

    def test_CONTROL_a_rejected_code_is_code_rejected_even_when_the_box_was_already_signed_in(self):
        self.signed_in_before(); b = self.box(); v = b.start('claude', 'owner@example.invalid')
        r = b.submit(v['attemptId'], f'BADCODE#{self.state_of(v)}')['attempt']
        self.assertEqual((r['status'], r['reason']), ('failed', 'code_rejected'))
        cur = b.current()['claude']
        self.assertEqual((cur['signedIn'], cur['account']), (True, 'owner@example.invalid'), 'the earlier sign-in is still what the box uses')
        self.assertEqual(self.submissions(), 1)

    def test_current_is_what_the_box_is_signed_in_as_not_the_latest_attempt(self):
        self.signed_in_before('someone-else@example.invalid'); b = self.box()
        v = b.start('claude', 'owner@example.invalid')
        b.submit(v['attemptId'], f'BADCODE#{self.state_of(v)}')
        cur = b.current()
        self.assertEqual((cur['claude']['signedIn'], cur['claude']['account']), (True, 'someone-else@example.invalid'))
        self.assertEqual(cur['codex']['signedIn'], False)


class Codex(Case):
    def test_codex_device_auth_shows_a_link_and_a_code_and_takes_nothing_back(self):
        b = self.box()
        v = b.start('codex')
        self.assertEqual((v['status'], v['flow'], v['takesPastedCode']), ('waiting', 'device-auth', False))
        self.assertTrue(v['link'].startswith('https://auth.openai.com/')); self.assertEqual(v['userCode'], 'WXYZ-12345')
        with self.assertRaises(FAC.Refused) as e: b.submit(v['attemptId'], 'AUTHCODE#whatever')
        self.assertEqual(e.exception.code, 409)
        self.assertEqual(b.advance(v['attemptId'])['status'], 'waiting', 'still waiting for the person')
        (self.fx / 'codex-approved').write_text('')      # the person approves on OpenAI's page
        end = time.time() + 10
        while time.time() < end and b._alive(b._get(v['attemptId'])['pane']): time.sleep(0.2)
        r = b.advance(v['attemptId'])
        self.assertEqual(r['status'], 'verified')
        # Codex's status names no account, but its token does: the pool labels the account with its e-mail claim.
        self.assertEqual((r['account'], r['accountId'], r['mode']), ('one@example.invalid', BS.account_of(self.auth_bytes())[0], 'add'))
        self.assertIsNone(r['userCode']); self.assertIsNone(r['link'])

    def test_codex_device_code_expiry_fails_login_process_ended(self):
        b = self.box(FIXTURE_DEVICE_TIMEOUT='0.5')
        v = b.start('codex'); time.sleep(1.5)
        r = b.advance(v['attemptId'])
        self.assertEqual(r['reason'], 'login_process_ended')
        self.assertIs(r['expired'], False, 'it ended long before its expiresAt: not read as the code running out')

    def test_a_codex_login_that_ends_at_its_expiry_is_marked_expired(self):
        b = self.box(FIXTURE_DEVICE_TIMEOUT='0.5')
        v = b.start('codex'); b._update(v['attemptId'], expiresAt=BS._iso(time.time() + 10)); time.sleep(1.5)
        r = b.advance(v['attemptId'])
        self.assertEqual((r['status'], r['reason'], r['expired']), ('failed', 'login_process_ended', True))


class CodexUnknown(Case):
    def test_CONTROL_codex_unknown_status_after_success_stays_verifying_with_its_terminal(self):
        b = self.box(); v = b.start('codex')
        (self.fx / 'codex-approved').write_text('')
        end = time.time() + 10
        while time.time() < end and b._alive(b._get(v['attemptId'])['pane']): time.sleep(0.2)
        good = b.bins['codex']; b.bins['codex'] = str(self.tmp / 'missing-cli')      # the status check can't run
        r = b.advance(v['attemptId'])
        self.assertEqual(r['status'], 'verifying', 'unknown is never a failure')
        self.assertTrue(b._exists(b._get(v['attemptId'])['pane']), 'the terminal is kept for the later check')
        b.bins['codex'] = good
        self.assertEqual(b.advance(v['attemptId'])['status'], 'verified', 'a later check settles it')
        self.assertFalse(b._exists(b._get(v['attemptId'])['pane']))


class Isolation(Case):
    def test_logins_run_only_on_the_controllers_own_tmux_socket(self):
        b = self.box(); v = b.start('claude')
        pane = b._get(v['attemptId'])['pane']
        self.assertTrue(b._alive(pane))
        default = subprocess.run(['tmux', 'has-session', '-t', f'={pane}'], capture_output=True, env={k: x for k, x in self.env.items() if k != 'TMUX'})
        self.assertNotEqual(default.returncode, 0, "the login isn't on the default tmux server where agent seats live")


class Bindings(Case):
    """The sign-in lands in the homes the box's agents read, run by the programs they run, or nothing runs."""
    def bound(self, rows, what):
        want = {'HOME': self.homes['agent_home'], 'CODEX_HOME': self.homes['codex_home'], 'CLAUDE_CONFIG_DIR': self.homes['claude_config_dir']}
        got = [r for r in rows if r['what'] == what]
        self.assertTrue(got, f'{what} ran')
        for r in got: self.assertEqual({k: r[k] for k in want}, want, f'{what} ran in the bound homes, not the inherited ones')

    def test_CONTROL_status_checks_and_logins_run_in_the_bound_homes(self):
        b = self.box(); v = b.start('claude'); b.submit(v['attemptId'], f'AUTHCODE#{self.state_of(v)}')
        c = b.start('codex'); (self.fx / 'codex-approved').write_text('')
        end = time.time() + 10
        while time.time() < end and b._alive(b._get(c['attemptId'])['pane']): time.sleep(0.2)
        self.assertEqual(b.advance(c['attemptId'])['status'], 'verified')
        rows = self.seen()
        self.bound(rows, 'codex status')
        # Claude's status runs in the bound homes, and once in that login's own scratch to verify THIS login (nothing inherited).
        st = [r for r in rows if r['what'] == 'claude status']
        dirs = {self.homes['claude_config_dir'], str(b._scratch(v['attemptId'], 'claude'))}
        self.assertTrue(st and all(r['HOME'] == self.homes['agent_home'] and r['CODEX_HOME'] == self.homes['codex_home'] and r['CLAUDE_CONFIG_DIR'] in dirs for r in st), st)
        self.assertIn(self.homes['claude_config_dir'], {r['CLAUDE_CONFIG_DIR'] for r in st})
        # The Codex LOGIN runs in its attempt's own scratch CODEX_HOME (its CLI deletes auth.json as it starts), with the agents' HOME;
        # the new auth.json lands in the agents' CODEX_HOME only after it succeeded (Preserve, below).
        login = [r for r in rows if r['what'] == 'codex login']
        self.assertTrue(login and all(r['HOME'] == self.homes['agent_home'] and r['CODEX_HOME'] == str(b._scratch(c['attemptId'])) for r in login), login)
        self.assertTrue((Path(self.homes['codex_home']) / 'auth.json').is_file())
        # The Claude LOGIN likewise runs in its own scratch CLAUDE_CONFIG_DIR (agents' HOME and CODEX_HOME); its sign-in lands in the
        # agents' CLAUDE_CONFIG_DIR only once it succeeded as the right account.
        cl = [r for r in rows if r['what'] == 'claude login']
        self.assertTrue(cl and all(r['HOME'] == self.homes['agent_home'] and r['CLAUDE_CONFIG_DIR'] == str(b._scratch(v['attemptId'], 'claude')) for r in cl), cl)
        self.assertTrue((Path(self.homes['claude_config_dir']) / '.credentials.json').is_file())

    def test_the_programs_and_homes_must_be_absolute(self):
        for k in ('claude', 'codex', 'agent_home', 'codex_home', 'claude_config_dir'):
            args = {'claude': str(BIN / 'claude'), 'codex': str(BIN / 'codex'), **self.homes, k: 'relative'}
            with self.assertRaises(ValueError): BS.Box(self.tmp / 'h', 'box-a', socket=self.sock, env=self.env, **args)

    def test_a_program_that_isnt_installed_refuses_to_start(self):
        b = self.box(); b.bins['codex'] = str(self.tmp / 'missing-cli')
        with self.assertRaises(FAC.Refused) as e: b.start('codex')
        self.assertEqual(e.exception.code, 503); self.assertEqual(b.list(), [], 'no attempt was recorded')
        self.assertEqual(e.exception.kind, 'not_set_up')

    def run_main(self, **env):
        """The controller's command line, as the server runs it, with a decoy claude/codex on PATH that leave a mark if run."""
        decoy = self.tmp / 'path-bin'; decoy.mkdir(exist_ok=True)
        for n in ('claude', 'codex'):
            (decoy / n).write_text(f'#!/bin/sh\ntouch "{self.tmp}/decoy-{n}-ran"\necho "Logged in"\n'); (decoy / n).chmod(0o755)
        e = {'PATH': f"{decoy}:{os.environ['PATH']}", 'SIGNIN_HOME': str(self.tmp / 'h'), 'SIGNIN_MACHINE': 'box-a', 'SIGNIN_TMUX_SOCKET': self.sock,
             'FIXTURE_HOME': str(self.fx), 'SIGNIN_CLAUDE': str(BIN / 'claude'), 'SIGNIN_CODEX': str(BIN / 'codex'),
             'SIGNIN_AGENT_HOME': self.homes['agent_home'], 'SIGNIN_CODEX_HOME': self.homes['codex_home'],
             'SIGNIN_CLAUDE_CONFIG_DIR': self.homes['claude_config_dir'], **env}
        e = {k: v for k, v in e.items() if v is not None}
        r = subprocess.run([sys.executable, '-I', str(HERE / 'signin_controller.py'), 'list'], capture_output=True, text=True, env=e, timeout=60)
        return json.loads(r.stdout.strip().splitlines()[-1])

    def test_CONTROL_without_every_binding_nothing_runs_and_nothing_is_found_on_PATH(self):
        self.assertIn('current', self.run_main(), 'with all five, the list answers')
        for k in ('SIGNIN_HOME', 'SIGNIN_MACHINE', *BS.BINDINGS):
            for v in (None, '', 'claude' if k in ('SIGNIN_CLAUDE', 'SIGNIN_CODEX') else '.codex' if k != 'SIGNIN_MACHINE' else 'bad box'):
                out = self.run_main(**{k: v})
                self.assertEqual(out.get('refused'), 503, f'{k}={v!r} refuses')
                self.assertIn(k, out['message']); self.assertIn("isn't set up", out['message'])
                self.assertEqual(out.get('kind'), 'not_set_up')
        self.assertFalse(list(self.tmp.glob('decoy-*-ran')), 'no program was looked up on PATH')


class CodexStatus(Case):
    """Codex's status words: read from both streams; "Not logged in" is never success, whatever the exit code."""
    def status(self, words, **env):
        self.fx.mkdir(parents=True, exist_ok=True)
        if words is not None: (self.fx / 'codex-status.txt').write_text(words)
        return self.box(**env)._status('codex')

    def test_CONTROL_not_logged_in_with_exit_0_is_not_signed_in(self):
        self.assertEqual(self.status('Not logged in'), (False, None))

    def test_not_logged_in_on_stderr_with_exit_1(self):
        self.assertEqual(self.status(None, FIXTURE_STATUS_STREAM='stderr'), (False, None))

    def test_logged_in_on_stderr_with_exit_0(self):
        self.assertEqual(self.status('Logged in using ChatGPT', FIXTURE_STATUS_STREAM='stderr'), (True, None))

    def test_logged_in_words_with_a_failing_exit_are_unknown(self):
        self.assertEqual(self.status('Logged in using ChatGPT', FIXTURE_STATUS_EXIT='1'), (None, None))

    def test_words_it_doesnt_recognise_are_unknown(self):
        self.assertEqual(self.status('Something else entirely'), (None, None))

    def test_claude_status_that_isnt_json_is_unknown(self):
        b = self.box(); b.bins['claude'] = '/usr/bin/true'
        self.assertEqual(b._status('claude'), (None, None))


class Expiry(Case):
    """An expired open sign-in is settled on read so the owner can start again."""
    def later(self, b, s=BS.LINK_TTL_S + 1):
        t = [time.time() + s]; b.clock = lambda: t[0]

    def test_CONTROL_an_expired_claude_attempt_is_settled_and_a_fresh_start_works(self):
        b = self.box(); v = b.start('claude'); pane = b._get(v['attemptId'])['pane']
        c = b.start('codex'); other = b._get(c['attemptId'])['pane']          # another open sign-in, not expired
        self.assertTrue(b._alive(pane))
        b._update(v['attemptId'], expiresAt=BS._iso(time.time() - 60)); b.expire_open()
        self.assertTrue(b._alive(other), "only that attempt's own terminal ends"); self.assertEqual(b._get(c['attemptId'])['status'], 'waiting')
        a = next(x for x in b.list() if x['attemptId'] == v['attemptId'])
        self.assertEqual((a['status'], a['reason'], a['link']), ('failed', 'login_process_ended', None))
        self.assertFalse(b._exists(pane), 'its own login was ended')
        self.assertEqual(self.submissions(), 0, 'nothing was typed')
        b.clock = time.time; w = b.start('claude')
        self.assertEqual(w['status'], 'waiting')
        self.assertIn(v['attemptId'], [x['attemptId'] for x in b.list()], 'the old attempt stays in the history')

    def test_claude_waits_30_minutes_for_its_code_and_codex_15(self):
        b = self.box(); v = b.start('claude'); c = b.start('codex')
        span = lambda x: BS.FAC._ts(x['expiresAt']) - BS.FAC._ts(x['createdAt'])
        self.assertEqual(span(b._get(v['attemptId'])), 1800, 'a slow claude.ai approval still has its code taken')
        self.assertEqual(span(b._get(c['attemptId'])), 900, "Codex's device code ends at 15 minutes")

    def test_an_expired_attempt_reads_expired_and_a_settled_one_never_does(self):
        b = self.box(); v = b.start('claude')
        self.assertIs(b.view(b._get(v['attemptId']))['expired'], False, 'waiting')
        b._update(v['attemptId'], expiresAt=BS._iso(time.time() - 60)); b.expire_open()
        a = next(x for x in b.list() if x['attemptId'] == v['attemptId'])
        self.assertEqual((a['status'], a['reason'], a['expired']), ('failed', 'login_process_ended', True))
        # The field speaks only for a failed attempt: a record carrying it in another state never reads expired.
        b._update(v['attemptId'], status='canceled')
        self.assertIs(b.view(b._get(v['attemptId']))['expired'], False)

    def test_an_unexpired_attempt_is_left_alone(self):
        b = self.box(); v = b.start('claude'); b.expire_open()
        self.assertEqual(b._get(v['attemptId'])['status'], 'waiting'); self.assertTrue(b._alive(b._get(v['attemptId'])['pane']))

    def test_an_approved_but_unchecked_codex_attempt_past_expiry_is_verified_not_failed(self):
        b = self.box(); v = b.start('codex'); (self.fx / 'codex-approved').write_text('')
        end = time.time() + 10
        while time.time() < end and b._alive(b._get(v['attemptId'])['pane']): time.sleep(0.2)
        self.later(b); b.expire_open()
        self.assertEqual(b._get(v['attemptId'])['status'], 'verified')

    def test_an_unapproved_codex_attempt_past_expiry_fails_and_its_login_ends(self):
        b = self.box(); v = b.start('codex'); pane = b._get(v['attemptId'])['pane']
        self.later(b); b.expire_open()
        a = b._get(v['attemptId']); self.assertEqual((a['status'], a['failure']['reason']), ('failed', 'login_process_ended'))
        self.assertIs(b.view(a)['expired'], True)
        self.assertFalse(b._exists(pane))

    def test_CONTROL_the_pages_read_settles_it_through_the_real_command(self):
        b = self.box('h'); v = b.start('claude')
        b._update(v['attemptId'], expiresAt=BS._iso(time.time() - 60))      # its link expired a minute ago
        out = Bindings.run_main(self)
        a = next(x for x in out['attempts'] if x['attemptId'] == v['attemptId'])
        self.assertEqual((a['status'], a['reason']), ('failed', 'login_process_ended'))


class SettleOnce(Case):
    """A settled state is written only from the state that settle read: two reads at once agree, and a terminal state never goes back
    when two GETs snapshot an expired, approved Codex attempt, the second must not write verifying over verified."""
    def test_CONTROL_a_stale_second_codex_settle_never_overwrites_verified(self):
        self.fx.mkdir(parents=True, exist_ok=True); (self.fx / 'codex-status.txt').write_text('Logged in using ChatGPT')   # signed in before
        b = self.box(); v = b.start('codex'); self.assertTrue(b._get(v['attemptId'])['priorSignedIn'])
        (self.fx / 'codex-approved').write_text('')
        end = time.time() + 10
        while time.time() < end and b._alive(b._get(v['attemptId'])['pane']): time.sleep(0.2)
        first, second = b._get(v['attemptId']), b._get(v['attemptId'])           # two reads' snapshots, both 'waiting'
        self.assertEqual(b._advance_codex(first)['status'], 'verified')          # the first ends the login and verifies
        self.assertEqual(b._advance_codex(second)['status'], 'verified', 'the second answers what is true now')
        a = b._get(v['attemptId'])
        self.assertEqual(a['status'], 'verified'); self.assertIsNone(a.get('verifyingAt'), 'never moved back to verifying')

    def test_two_expiry_reads_at_once_agree(self):
        self.fx.mkdir(parents=True, exist_ok=True); (self.fx / 'codex-status.txt').write_text('Logged in using ChatGPT')
        b = self.box(); v = b.start('codex'); (self.fx / 'codex-approved').write_text('')
        end = time.time() + 10
        while time.time() < end and b._alive(b._get(v['attemptId'])['pane']): time.sleep(0.2)
        b._update(v['attemptId'], expiresAt=BS._iso(time.time() - 60))
        snap = b._get(v['attemptId']); b.expire_open()
        b._advance_codex(snap); b.expire_open()                                    # a late reader with the old snapshot
        self.assertEqual(b._get(v['attemptId'])['status'], 'verified')

    def test_a_stale_claude_advance_never_consumes_or_types_after_another_settle(self):
        b = self.box(); v = b.start('claude')
        stale = dict(b._get(v['attemptId']))
        b._update(v['attemptId'], expiresAt=BS._iso(time.time() - 60)); b.expire_open()   # an expiry read settles it first
        self.assertEqual(b._get(v['attemptId'])['status'], 'failed')
        out = b.advance(v['attemptId'])
        self.assertEqual(out['status'], 'failed'); self.assertEqual(self.submissions(), 0)
        self.assertEqual(b._settle(v['attemptId'], 'waiting', status='verifying')[1], False, 'a terminal state is never left by a stale settle')
        self.assertEqual(stale['status'], 'waiting')


class MissingCodexHome(Case):
    """A machine using Claude: SIGNIN_CODEX_HOME names a folder nobody has made (no Codex sign-in yet). The CLI errors there, which read as
    'couldn't check'. A missing home is simply not signed in, and the first Codex sign-in creates it."""
    def test_a_missing_codex_home_is_not_signed_in_and_a_sign_in_creates_it(self):
        gone = Path(self.tmp) / 'never-made' / '.codex'
        b = BS.Box(self.tmp / 'mh', 'mh', socket=self.sock, claude=str(BIN / 'claude'), codex=str(BIN / 'codex'), env=self.env, **{**self.homes, 'codex_home': str(gone)})
        self.assertEqual(b._status('codex'), (False, None))
        self.assertFalse(gone.exists(), 'reading never makes it')
        self.assertIs(b.current()['codex']['signedIn'], False)

class StartAgain(Case):
    """Starting a new sign-in replaces exactly the open, waiting attempt, or starts nothing."""
    def ended(self, b, aid):
        end = time.time() + 10
        while time.time() < end and b._alive(b._get(aid)['pane']): time.sleep(0.2)

    def test_codex_a_new_sign_in_replaces_exactly_the_open_one(self):
        b = self.box(); a = b.start('codex'); pane = b._get(a['attemptId'])['pane']
        n = b.start('codex', replaces=a['attemptId'])
        self.assertEqual(n['status'], 'waiting'); self.assertNotEqual(n['attemptId'], a['attemptId'])
        self.assertTrue(n['link'].startswith('https://auth.openai.com/')); self.assertTrue(n['userCode'])
        old = b._get(a['attemptId']); self.assertEqual((old['status'], old['userCode'], old['verificationUrl']), ('superseded', None, None))
        self.assertFalse(b._exists(pane), "the old login's own terminal ended")
        self.assertIn(a['attemptId'], [x['attemptId'] for x in b.list()], 'the old attempt stays in the history')

    def test_CONTROL_an_approved_but_unchecked_codex_sign_in_is_settled_never_thrown_away(self):
        b = self.box(); a = b.start('codex'); (self.fx / 'codex-approved').write_text(''); self.ended(b, a['attemptId'])
        with self.assertRaises(FAC.Refused) as e: b.start('codex', replaces=a['attemptId'])
        self.assertEqual((e.exception.code, str(e.exception)), (409, BS.CHANGED))
        self.assertEqual(b._get(a['attemptId'])['status'], 'verified', 'the approval was kept')
        self.assertEqual([x['attemptId'] for x in b.list() if x['provider'] == 'codex'], [a['attemptId']], 'nothing was started')

    def test_CONTROL_a_replaced_or_settled_attempt_starts_nothing(self):
        b = self.box(); a = b.start('codex'); n = b.start('codex')          # a second press elsewhere already replaced it
        with self.assertRaises(FAC.Refused) as e: b.start('codex', replaces=a['attemptId'])
        self.assertEqual(e.exception.code, 409)
        with self.assertRaises(FAC.Refused) as e: b.start('codex', replaces='box-a-codex-20000101T000000Z-000000')
        self.assertEqual(e.exception.code, 404, 'an attempt that never existed is not "changed"')
        self.assertEqual(b._get(n['attemptId'])['status'], 'waiting', 'the newer open one is untouched')
        self.assertTrue(b._alive(b._get(n['attemptId'])['pane']))
        v = b._update(n['attemptId'], status='verifying')                  # an attempt that is finishing is never replaced
        with self.assertRaises(FAC.Refused): b.start('codex', replaces=v['attemptId'])
        with self.assertRaises(FAC.Refused) as e: b.start('claude', replaces=n['attemptId'])
        self.assertEqual(e.exception.code, 404, "another provider's attempt is not this one")
        self.assertEqual(len(b.list()), 2)

    def test_a_sign_in_that_ended_on_its_own_is_replaced_too(self):
        # The device login ended (fixture timeout) between the page's read and the press; refusing that press
        # would have left the owner with no new sign-in. A failed newest attempt is the one they meant.
        b = self.box(FIXTURE_DEVICE_TIMEOUT='0.5'); a = b.start('codex'); self.ended(b, a['attemptId'])
        self.assertEqual(b.advance(a['attemptId'])['status'], 'failed')
        n = b.start('codex', replaces=a['attemptId'])
        self.assertEqual(n['status'], 'waiting'); self.assertEqual(b._get(a['attemptId'])['status'], 'failed', 'its own result stays')

    def test_CONTROL_an_approval_that_lands_after_the_first_read_is_kept_for_Check(self):
        # The read before the lock saw the login running; the owner approved, the login ended, and the
        # locked section still saw 'waiting'. The locked section now looks at the login itself.
        b = self.box(); a = b.start('codex')
        b._advance_codex = lambda x: b.view(x)          # the earlier read: it saw the login still running
        (self.fx / 'codex-approved').write_text(''); self.ended(b, a['attemptId'])
        with self.assertRaises(FAC.Refused) as e: b.start('codex', replaces=a['attemptId'])
        self.assertEqual(e.exception.code, 409)
        self.assertEqual(b._get(a['attemptId'])['status'], 'waiting'); self.assertTrue(b._exists(b._get(a['attemptId'])['pane']), 'its result kept')
        del b._advance_codex
        self.assertEqual(b.advance(a['attemptId'])['status'], 'verified', 'Check settles it')

    def test_CONTROL_a_pasted_claude_code_already_taken_in_is_never_discarded(self):
        b = self.box(); a = b.start('claude')
        FAC.AuthCode(clock=b.clock, handoff=b.handoff).submit({'attemptId': a['attemptId'], 'code': f"AUTHCODE#{self.state_of(a)}"})
        with self.assertRaises(FAC.Refused) as e: b.start('claude', replaces=a['attemptId'])
        self.assertEqual(e.exception.code, 409); self.assertEqual(b._get(a['attemptId'])['status'], 'waiting')

    def test_CONTROL_a_code_arriving_while_a_restart_retires_its_attempt_is_refused_never_stranded(self):
        # The code was admitted after the restart's inbox check and before its supersede write (the module
        # stores codes under its own inbox lock), so it was 'received' for an attempt that was then superseded and never consumed.
        import threading
        b = self.box(); a = b.start('claude'); code = f"AUTHCODE#{self.state_of(a)}"; got = {}
        real_end = b._end
        def end_then_paste(pane):
            if not got:
                def paste():
                    try: got['r'] = b.submit(a['attemptId'], code)
                    except FAC.Refused as e: got['r'] = e
                t = threading.Thread(target=paste); got['t'] = t; t.start(); time.sleep(0.5)   # the paste arrives now
            real_end(pane)
        b._end = end_then_paste
        n = b.start('claude', replaces=a['attemptId']); got['t'].join(20)
        self.assertEqual(n['status'], 'waiting'); self.assertEqual(b._get(a['attemptId'])['status'], 'superseded')
        self.assertIsInstance(got['r'], FAC.Refused, 'the late paste is refused'); self.assertEqual(got['r'].code, 409)
        self.assertFalse((FAC.inbox_dir(b.handoff) / f"{a['attemptId']}.json").exists(), 'no stranded code')
        self.assertEqual(self.submissions(), 0)

    def test_claude_a_new_sign_in_keeps_the_account_the_owner_named(self):
        b = self.box(); a = b.start('claude', 'owner@example.invalid'); n = b.start('claude', replaces=a['attemptId'])
        self.assertEqual((n['status'], n['intendedAccount']), ('waiting', 'owner@example.invalid'))
        self.assertEqual(b._get(a['attemptId'])['status'], 'superseded')
        self.assertEqual(self.login_email(), 'owner@example.invalid', 'the field absent: the old address is the login hint')

    def login_email(self):
        """The --email the newest Claude login was given (None: no login hint)."""
        a = [r['argv'] for r in self.seen() if r['what'] == 'claude login'][-1]
        return a[a.index('--email') + 1] if '--email' in a else None

    def test_claude_a_new_sign_in_takes_a_changed_or_cleared_e_mail(self):
        # A mistyped e-mail was stuck until the link expired: a restart with no e-mail reuses it, and '' was refused.
        b = self.box(); a = b.start('claude', 'typo@example.invalid')
        self.assertEqual(self.login_email(), 'typo@example.invalid')
        n = b.start('claude', 'owner@example.invalid', replaces=a['attemptId'])
        self.assertEqual((n['intendedAccount'], self.login_email()), ('owner@example.invalid', 'owner@example.invalid'), 'a changed address replaces it')
        c = b.start('claude', '', replaces=n['attemptId'])
        self.assertEqual((c['status'], c['intendedAccount'], self.login_email()), ('waiting', None, None), "cleared: no --email, no hint")
        self.assertEqual(b.start('claude', '')['intendedAccount'], None, "'' on a first start is no hint too")
        with self.assertRaises(FAC.Refused) as e: b.start('codex', '')
        self.assertEqual(e.exception.code, 400, 'Codex takes no e-mail, not even an empty one')

    def test_the_command_line_takes_replaces_and_a_bad_one_is_refused(self):
        b = self.box('h'); a = b.start('codex')
        e = {'PATH': os.environ['PATH'], 'SIGNIN_HOME': str(self.tmp / 'h'), 'SIGNIN_MACHINE': 'box-a', 'SIGNIN_TMUX_SOCKET': self.sock,
             'FIXTURE_HOME': str(self.fx), 'SIGNIN_CLAUDE': str(BIN / 'claude'), 'SIGNIN_CODEX': str(BIN / 'codex'),
             'SIGNIN_AGENT_HOME': self.homes['agent_home'], 'SIGNIN_CODEX_HOME': self.homes['codex_home'], 'SIGNIN_CLAUDE_CONFIG_DIR': self.homes['claude_config_dir'],
             # The tmux server this test's Box started lives under TMUX_TMPDIR when that is set (as signin-server.mjs passes it on):
             # without it the command line looks in /tmp, finds no login and refuses (it matters wherever TMUX_TMPDIR is set).
             **({'TMUX_TMPDIR': os.environ['TMUX_TMPDIR']} if os.environ.get('TMUX_TMPDIR') else {})}
        run = lambda *argv: json.loads(subprocess.run([sys.executable, '-I', str(HERE / 'signin_controller.py'), *argv], capture_output=True, text=True, env=e, timeout=60).stdout.strip().splitlines()[-1])
        out = run('start', 'codex', '--replaces', a['attemptId'])
        # A loaded machine can refuse this call. Said in full, with the attempt and its terminal as
        # this process sees them, so the next one names its cause (the "login ended" check: a tmux query that failed, or the login exited).
        self.assertEqual(out.get('status'), 'waiting', self.why(out, b, a))
        self.assertEqual(b._get(a['attemptId'])['status'], 'superseded')
        self.assertEqual(run('start', 'codex', '--replaces', a['attemptId'])['refused'], 409, 'the same press twice starts one')
        self.assertEqual(run('start', 'codex', '--replaces', 'no spaces allowed')['refused'], 400)
        self.assertEqual(run('start', 'codex', '--replaces')['refused'], 400)


class Cancel(Case):
    """A Claude sign-in whose browser step failed could only be stopped from the shell: Cancel ends a sign-in that is still waiting for
    its owner (its login and its terminal), and never one whose result is already on its way."""
    def ended(self, b, aid):
        end = time.time() + 10
        while time.time() < end and b._alive(b._get(aid)['pane']): time.sleep(0.2)

    def test_a_waiting_sign_in_is_canceled_its_terminal_ends_and_the_card_can_start_again(self):
        for provider in ('claude', 'codex'):
            b = self.box(f'box-{provider}'); a = b.start(provider); pane = b._get(a['attemptId'])['pane']
            self.assertIs(a['canCancel'], True, 'a waiting sign-in says it can be canceled')
            v = b.cancel(a['attemptId'])
            self.assertEqual((v['status'], v['link'], v['userCode'], v['canCancel']), ('canceled', None, None, False))
            rec = b._get(a['attemptId']); self.assertEqual((rec['verificationUrl'], rec['userCode']), (None, None))
            self.assertFalse(b._exists(pane), "its login's own terminal ended")
            self.assertEqual(b.cancel(a['attemptId'])['status'], 'canceled', 'the same press twice is the same answer')
            n = b.start(provider); self.assertEqual(n['status'], 'waiting', 'a fresh start works after it')
            self.assertEqual(b._get(a['attemptId'])['status'], 'canceled', 'and the canceled one stays canceled in the history')
        self.assertEqual(self.submissions(), 0)

    def test_CONTROL_only_a_waiting_sign_in_can_be_canceled(self):
        b = self.box(); a = b.start('claude')
        b._update(a['attemptId'], status='verifying')
        self.assertIs(b.view(b._get(a['attemptId']))['canCancel'], False)
        with self.assertRaises(FAC.Refused) as e: b.cancel(a['attemptId'])
        self.assertEqual(e.exception.code, 409); self.assertEqual(b._get(a['attemptId'])['status'], 'verifying', 'a finishing one is left alone')
        self.assertTrue(b._exists(b._get(a['attemptId'])['pane']))
        with self.assertRaises(FAC.Refused) as e: b.cancel('box-a-claude-20000101T000000Z-000000')
        self.assertEqual(e.exception.code, 404)

    def test_CONTROL_an_approved_but_unchecked_codex_sign_in_is_settled_never_thrown_away(self):
        b = self.box(); a = b.start('codex'); (self.fx / 'codex-approved').write_text(''); self.ended(b, a['attemptId'])
        with self.assertRaises(FAC.Refused) as e: b.cancel(a['attemptId'])
        self.assertEqual(e.exception.code, 409); self.assertEqual(b._get(a['attemptId'])['status'], 'verified', 'the approval was kept')

    def test_CONTROL_an_approval_that_lands_after_the_first_read_is_kept_for_Check(self):
        b = self.box(); a = b.start('codex')
        b._advance_codex = lambda x: b.view(x)          # the earlier read saw the login still running
        (self.fx / 'codex-approved').write_text(''); self.ended(b, a['attemptId'])
        with self.assertRaises(FAC.Refused) as e: b.cancel(a['attemptId'])
        self.assertEqual(e.exception.code, 409); self.assertEqual(b._get(a['attemptId'])['status'], 'waiting')
        del b._advance_codex
        self.assertEqual(b.advance(a['attemptId'])['status'], 'verified', 'Check settles it')

    def test_CONTROL_a_pasted_claude_code_already_taken_in_is_never_discarded(self):
        b = self.box(); a = b.start('claude')
        FAC.AuthCode(clock=b.clock, handoff=b.handoff).submit({'attemptId': a['attemptId'], 'code': f"AUTHCODE#{self.state_of(a)}"})
        with self.assertRaises(FAC.Refused) as e: b.cancel(a['attemptId'])
        self.assertEqual(e.exception.code, 409); self.assertEqual(b._get(a['attemptId'])['status'], 'waiting')

    def test_the_command_line_cancels(self):
        b = self.box('h'); a = b.start('claude')
        e = {'PATH': os.environ['PATH'], 'SIGNIN_HOME': str(self.tmp / 'h'), 'SIGNIN_MACHINE': 'box-a', 'SIGNIN_TMUX_SOCKET': self.sock,
             'FIXTURE_HOME': str(self.fx), 'SIGNIN_CLAUDE': str(BIN / 'claude'), 'SIGNIN_CODEX': str(BIN / 'codex'),
             'SIGNIN_AGENT_HOME': self.homes['agent_home'], 'SIGNIN_CODEX_HOME': self.homes['codex_home'], 'SIGNIN_CLAUDE_CONFIG_DIR': self.homes['claude_config_dir'],
             # The tmux server this test's Box started lives under TMUX_TMPDIR when that is set (as signin-server.mjs passes it on):
             # without it the command line looks in /tmp, finds no login and refuses (it matters wherever TMUX_TMPDIR is set).
             **({'TMUX_TMPDIR': os.environ['TMUX_TMPDIR']} if os.environ.get('TMUX_TMPDIR') else {})}
        run = lambda *argv: json.loads(subprocess.run([sys.executable, '-I', str(HERE / 'signin_controller.py'), *argv], capture_output=True, text=True, env=e, timeout=60).stdout.strip().splitlines()[-1])
        out = run('cancel', a['attemptId'])   # can be slow on a loaded machine: said in full (see StartAgain's command-line test)
        self.assertEqual(out.get('status'), 'canceled', self.why(out, b, a))
        self.assertEqual(run('cancel', 'box-a-claude-20000101T000000Z-000000')['refused'], 404)


class Preserve(Case):
    """The real CLI deletes CODEX_HOME/auth.json as its device login starts, so two unapproved Codex starts could leave a signed-in
    machine signed out. A Codex sign-in never touches the agents' sign-in until a new one has succeeded."""
    def auth(self): return Path(self.homes['codex_home']) / 'auth.json'

    def signed_in_before(self):
        self.auth().parent.mkdir(parents=True, exist_ok=True); self.auth().write_text('{"tokens": {"invented": "existing"}}'); os.chmod(self.auth(), 0o600)

    def test_CONTROL_an_unapproved_replaced_or_expired_codex_sign_in_leaves_the_existing_one(self):
        self.signed_in_before(); b = self.box(FIXTURE_DEVICE_TIMEOUT='600')
        a = b.start('codex'); self.assertEqual(self.auth().read_text(), '{"tokens": {"invented": "existing"}}', 'untouched while waiting')
        self.assertEqual(b.current()['codex']['signedIn'], True)
        n = b.start('codex', replaces=a['attemptId']); self.assertIn('existing', self.auth().read_text(), 'untouched by a replace')
        b._update(n['attemptId'], expiresAt=BS._iso(time.time() - 60)); b.expire_open()
        self.assertEqual(b._get(n['attemptId'])['status'], 'failed')
        self.assertIn('existing', self.auth().read_text(), 'untouched by an expiry'); self.assertEqual(b.current()['codex']['signedIn'], True)
        self.assertEqual([p.name for p in (b.home / 'codex-login').iterdir()], [], 'no scratch home is kept for ended attempts')

    def test_an_approved_first_codex_sign_in_is_placed_atomically_0600_and_keeps_no_copy(self):
        # With the pool, an approved sign-in becomes the agents' sign-in only when there is none; one that is there is kept
        # (Pool). This one is the first: complete file, one rename, 0600, no copy left behind.
        self.auth().parent.mkdir(parents=True, exist_ok=True); b = self.box()
        a = b.start('codex'); (self.fx / 'codex-approved').write_text('')
        end = time.time() + 10
        while time.time() < end and b._alive(b._get(a['attemptId'])['pane']): time.sleep(0.2)
        self.assertEqual(b.advance(a['attemptId'])['status'], 'verified')
        self.assertIn('new-login', self.auth().read_text()); self.assertEqual(oct(self.auth().stat().st_mode & 0o777), oct(0o600))
        self.assertFalse(b._scratch(a['attemptId']).exists(), 'the scratch copy of the new credentials is gone')
        self.assertEqual([p.name for p in self.auth().parent.iterdir() if p.name.endswith('.tmp')], [])

    def test_CONTROL_a_login_that_says_it_succeeded_but_wrote_nothing_never_verifies_on_the_old_sign_in(self):
        self.signed_in_before(); b = self.box()
        a = b.start('codex'); (self.fx / 'codex-approved').write_text('')
        end = time.time() + 10
        while time.time() < end and b._alive(b._get(a['attemptId'])['pane']): time.sleep(0.2)
        (b._scratch(a['attemptId']) / 'auth.json').unlink()                # as if it stored its credentials somewhere else
        r = b.advance(a['attemptId'])
        self.assertEqual((r['status'], r['reason']), ('failed', 'verification_unavailable'))
        self.assertIn('existing', self.auth().read_text(), 'the existing sign-in stays')

    def test_CONTROL_a_superseded_attempts_late_result_never_overwrites_the_newer_sign_in(self):
        # A's settle read A as open, paused before promoting; B superseded A, was approved and verified; A then
        # promoted its own auth.json over B's.
        b = self.box()
        a = b.start('codex'); (self.fx / 'codex-approved').write_text(''); self.wait_ended(b, a['attemptId'])
        (b._scratch(a['attemptId']) / 'auth.json').write_text('{"tokens": {"invented": "attempt-A"}}')
        stale = dict(b._get(a['attemptId']))                                 # A's settle read it here, still waiting
        n = b.start('codex'); self.assertEqual(b._get(a['attemptId'])['status'], 'superseded')
        (self.fx / 'codex-approved').write_text(''); self.wait_ended(b, n['attemptId'])
        self.assertEqual(b.advance(n['attemptId'])['status'], 'verified'); self.assertIn('new-login', self.auth().read_text())
        self.assertEqual(b._advance_codex(stale)['status'], 'superseded')    # A's paused settle resumes
        self.assertIn('new-login', self.auth().read_text(), "B's sign-in stays"); self.assertNotIn('attempt-A', self.auth().read_text())

    def test_CONTROL_a_page_read_during_a_start_never_removes_the_new_attempts_scratch_home(self):
        # A read's cleanup ran while a start had created its scratch home but not yet published its attempt.
        import threading
        p = Path(self.homes['codex_home']); p.mkdir(parents=True, exist_ok=True); (p / 'config.toml').write_text('x = 1\n')
        b = self.box(FIXTURE_DEVICE_TIMEOUT='600'); real = b._tmux; t = {}
        def tmux(*args, **kw):
            if args[:1] == ('new-session',) and 't' not in t:
                t['t'] = threading.Thread(target=b.expire_open); t['t'].start(); time.sleep(0.5)   # the page's read arrives now
            return real(*args, **kw)
        b._tmux = tmux
        a = b.start('codex'); t['t'].join(20)
        self.assertEqual(a['status'], 'waiting')
        self.assertTrue((b._scratch(a['attemptId']) / 'config.toml').is_file(), 'its scratch home and config are still there')

    def wait_ended(self, b, aid):
        end = time.time() + 10
        while time.time() < end and b._alive(b._get(aid)['pane']): time.sleep(0.2)

    def test_the_agents_config_toml_comes_along_so_the_login_behaves_the_same(self):
        p = Path(self.homes['codex_home']); p.mkdir(parents=True, exist_ok=True); (p / 'config.toml').write_text('cli_auth_credentials_store = "file"\n')
        b = self.box(FIXTURE_DEVICE_TIMEOUT='600'); a = b.start('codex')
        self.assertEqual((b._scratch(a['attemptId']) / 'config.toml').read_text(), 'cli_auth_credentials_store = "file"\n')
        self.assertEqual(oct(b._scratch(a['attemptId']).stat().st_mode & 0o777), oct(0o700))


class Pool(Case):
    """The workspace's Codex accounts are a pool (the trusted workspace; Core's rig auth layout): adding an account keeps every other,
    re-authenticating must be the same account, choosing one keeps the current one's newest tokens, and failure changes nothing."""
    def as_account(self, acc, email, person=None):
        """The next approval signs in as this login: acc is the WORKSPACE id; person the id_token's person (None: one derived from the
        e-mail; '-': an id_token that names no person)."""
        self.fx.mkdir(parents=True, exist_ok=True); (self.fx / 'codex-account.txt').write_text(f'{acc} {email}' + (f' {person}' if person else ''))

    def approve(self, b, mode='add', account=None, by=None, check=True):
        v = b.start('codex', mode=mode, account=account, by=by); (self.fx / 'codex-approved').write_text('')
        end = time.time() + 10
        while time.time() < end and b._alive(b._get(v['attemptId'])['pane']): time.sleep(0.2)
        return b.advance(v['attemptId']) if check else v

    def ids(self, b): return {a['accountId']: a for a in b.accounts()}
    def pool(self, b): return sorted(p.name for p in b._pool().glob('*.json'))

    def test_adding_an_account_keeps_the_one_the_seats_use_and_every_other(self):
        b = self.box(); self.as_account('acct-A', 'a@example.invalid'); A = self.approve(b, by='first@example.invalid')
        self.assertEqual((A['status'], A['account']), ('verified', 'a@example.invalid'))
        self.as_account('acct-B', 'b@example.invalid'); B = self.approve(b, by='second@example.invalid')
        self.assertEqual(B['status'], 'verified')
        acc = self.ids(b)
        self.assertEqual(set(acc), {A['accountId'], B['accountId']}); self.assertNotEqual(A['accountId'], B['accountId'])
        self.assertTrue(acc[A['accountId']]['active'], 'the seats keep A'); self.assertFalse(acc[B['accountId']]['active'])
        self.assertEqual((acc[A['accountId']]['addedBy'], acc[B['accountId']]['addedBy']), ('first@example.invalid', 'second@example.invalid'), 'attribution only')
        self.assertEqual(BS.account_of(self.auth_bytes())[0], A['accountId'])
        self.assertEqual(self.pool(b), sorted([f"{A['accountId']}.json", f"{B['accountId']}.json"]), "Core's rig auth layout")
        for p in b._pool().glob('*.json'): self.assertEqual(oct(p.stat().st_mode & 0o777), oct(0o600))

    def test_CONTROL_a_failed_or_expired_add_changes_no_account(self):
        b = self.box(FIXTURE_DEVICE_TIMEOUT='600'); self.as_account('acct-A', 'a@example.invalid'); A = self.approve(b)
        before = (self.auth_bytes(), self.pool(b))
        v = b.start('codex'); b._update(v['attemptId'], expiresAt=BS._iso(time.time() - 60)); b.expire_open()
        self.assertEqual(b._get(v['attemptId'])['status'], 'failed'); self.assertEqual((self.auth_bytes(), self.pool(b)), before)

    def test_reauthenticating_must_be_the_same_account(self):
        b = self.box(); self.as_account('acct-A', 'a@example.invalid'); A = self.approve(b)
        self.as_account('acct-B', 'b@example.invalid')
        r = self.approve(b, mode='reauth', account=A['accountId'])
        self.assertEqual((r['status'], r['reason'], r['account']), ('failed', 'signed_in_as_other_account', 'b@example.invalid'))
        self.assertEqual(set(self.ids(b)), {A['accountId']}, 'nothing was added'); self.assertEqual(BS.account_of(self.auth_bytes())[0], A['accountId'])
        self.as_account('acct-A', 'a@example.invalid')
        r = self.approve(b, mode='reauth', account=A['accountId']); self.assertEqual(r['status'], 'verified')
        with self.assertRaises(FAC.Refused) as e: b.start('codex', mode='reauth', account='codex-000000000000')
        self.assertEqual(e.exception.code, 404)
        with self.assertRaises(FAC.Refused): b.start('codex', mode='reauth')

    def test_choosing_an_account_keeps_the_current_ones_newest_tokens_and_removing_spares_the_active(self):
        b = self.box(); self.as_account('acct-A', 'a@example.invalid'); A = self.approve(b)
        self.as_account('acct-B', 'b@example.invalid'); B = self.approve(b)
        cur = Path(self.homes['codex_home']) / 'auth.json'
        refreshed = json.loads(cur.read_text()); refreshed['tokens']['invented'] = 'A-refreshed'; cur.write_text(json.dumps(refreshed))   # Codex refreshed A
        out = b.use(B['accountId']); self.assertEqual(out['note'], BS.TIMING); self.assertIn('may switch to it sooner', out['note'])
        self.assertEqual(BS.account_of(self.auth_bytes())[0], B['accountId'])
        self.assertIn('A-refreshed', (b._pool() / f"{A['accountId']}.json").read_text(), "A's newest tokens were kept")
        with self.assertRaises(FAC.Refused) as e: b.remove(B['accountId'])
        self.assertEqual(e.exception.code, 409, 'the account the seats use stays')
        b.remove(A['accountId']); self.assertEqual(set(self.ids(b)), {B['accountId']})
        with self.assertRaises(FAC.Refused) as e: b.use(A['accountId'])
        self.assertEqual(e.exception.code, 404)

    def test_CONTROL_a_sign_in_that_is_there_but_not_a_pool_account_is_never_replaced(self):
        # An API-key login, bytes that don't parse, a file that can't be read: present is not absent. Neither an
        # add nor a Use replaces it; the new account waits in the pool, and nothing else is adopted or made up.
        cur = Path(self.homes['codex_home']); cur.mkdir(parents=True, exist_ok=True); f = cur / 'auth.json'
        for n, seed in enumerate([json.dumps({'OPENAI_API_KEY': 'sk-invented-not-a-key', 'tokens': None}).encode(), b'not json at all', b'{}']):
            with self.subTest(seed=n):
                f.unlink(missing_ok=True); f.write_bytes(seed)
                if n == 2: f.chmod(0o000)   # can't be read
                b = self.box(); self.assertTrue(b.other_active())
                self.as_account(f'acct-N{n}', f'n{n}@example.invalid'); r = self.approve(b)
                self.assertEqual((r['status'], r['accountId']), ('verified', 'codex-' + hashlib.sha256(f'acct-N{n}:user-n{n}'.encode()).hexdigest()[:12]))   # workspace:person
                acc = self.ids(b)
                self.assertEqual(list(acc), [r['accountId']], 'nothing else was adopted or made up'); self.assertFalse(acc[r['accountId']]['active'])
                with self.assertRaises(FAC.Refused) as e: b.use(r['accountId'])
                self.assertEqual(e.exception.code, 409); self.assertIn("It's kept as it is", str(e.exception))
                f.chmod(0o600); self.assertEqual(f.read_bytes(), seed, 'the existing sign-in is byte-for-byte unchanged')
                self.assertTrue(b.other_active())
                for q in b._pool().glob('*.json'): q.unlink()
                (b.home / 'accounts.json').unlink(missing_ok=True)

    def test_a_login_that_predates_the_pool_is_adopted_not_lost(self):
        cur = Path(self.homes['codex_home']); cur.mkdir(parents=True, exist_ok=True)
        b64 = lambda o: __import__('base64').urlsafe_b64encode(json.dumps(o).encode()).decode().rstrip('=')
        (cur / 'auth.json').write_text(json.dumps({'tokens': {'account_id': 'acct-OLD', 'id_token': b64({}) + '.' + b64({'email': 'old@example.invalid'}) + '.x'}}))
        b = self.box(); old = BS.account_of((cur / 'auth.json').read_bytes())[0]
        self.assertEqual([(a['accountId'], a['active'], a['label']) for a in b.accounts()], [(old, True, 'old@example.invalid')])
        self.as_account('acct-B', 'b@example.invalid'); self.approve(b)
        self.assertTrue((b._pool() / f'{old}.json').is_file(), 'adopted into the pool before anything else was placed')
        self.assertEqual(BS.account_of((cur / 'auth.json').read_bytes())[0], old)



    def everywhere(self, needle):
        """Every file on this test's machine that still holds needle (the login's own bytes)."""
        # Everything this test's machine holds (the agents' homes, this provider's home, scratch homes), except the fixture CLIs' own
        # inputs (which name the invented account they sign in as).
        return [str(f.relative_to(self.tmp)) for f in self.tmp.rglob('*')
                if f.is_file() and not f.is_symlink() and self.fx not in f.parents and needle in f.read_bytes()]

    def test_sign_out_removes_every_copy_of_the_agents_account_and_spares_the_others(self):
        b = self.box(); self.as_account('acct-A', 'a@example.invalid'); A = self.approve(b)
        self.as_account('acct-B', 'b@example.invalid'); B = self.approve(b)
        codex = Path(self.homes['codex_home'])
        self.assertTrue(self.everywhere(b'acct-A'), 'the fixture login is on the machine before')
        out = b.signout(A['accountId'])
        so = out['signedOut']
        self.assertEqual((so['provider'], so['accountId'], so['label'], so['wasActive'], so['removedActive'], so['copies'], so['kept'], so['unchecked'], so['complete']),
                         ('codex', A['accountId'], 'a@example.invalid', True, True, 1, 0, 0, True))
        self.assertFalse((codex / 'auth.json').exists(), "the agents' sign-in is gone")
        self.assertEqual(self.everywhere(b'acct-A'), [], 'no stored copy of that login remains anywhere')
        self.assertNotIn(A['accountId'], b._meta())
        self.assertEqual(set(self.ids(b)), {B['accountId']}, 'the other account stays, with its copy')
        self.assertTrue(self.everywhere(b'acct-B'))
        with self.assertRaises(FAC.Refused) as e: b.use(A['accountId'])
        self.assertEqual(e.exception.code, 404, 'a signed-out account can never be made active again')
        # Signing out an account the seats aren't using removes its copy too (as Remove does); a second sign-out is a 404.
        b.signout(B['accountId']); self.assertEqual((self.ids(b), self.everywhere(b'acct-B')), ({}, []))
        with self.assertRaises(FAC.Refused) as e: b.signout(A['accountId'])
        self.assertEqual(e.exception.code, 404)

    def test_sign_out_and_remove_take_every_copy_of_that_login_including_cores(self):
        b = self.box(); self.as_account('acct-A', 'a@example.invalid'); A = self.approve(b)
        self.as_account('acct-B', 'b@example.invalid'); B = self.approve(b)
        pool = b._pool(); a_bytes = (pool / f"{A['accountId']}.json").read_bytes(); b_bytes = (pool / f"{B['accountId']}.json").read_bytes()
        (pool / 'before-switch-20000101T075000123Z.json').write_bytes(a_bytes)      # Core's switch, while A was active
        (pool / 'work.json').write_bytes(a_bytes.replace(b'new-login', b'refreshed'))   # rig auth save, a refreshed copy of A
        (pool / 'before-switch-20000101T080000456Z.json').write_bytes(b_bytes)      # B's, kept
        os.link(pool / 'work.json', pool / 'hard.json')                                # a hardlinked copy: a name, so it goes
        os.symlink(pool / 'work.json', pool / 'link.json')                             # a link to it: goes too
        (pool / f".{A['accountId']}.json.4242.abcdef.tmp").write_bytes(a_bytes)       # a crashed _put's full copy
        out = b.signout(A['accountId'])['signedOut']
        self.assertEqual((out['copies'], out['kept'], out['unchecked'], out['complete']), (6, 0, 0, True))
        left = sorted(p.name for p in pool.iterdir())
        self.assertEqual(left, sorted([f"{B['accountId']}.json", 'before-switch-20000101T080000456Z.json']), "only B's copies stay")
        self.assertEqual(self.everywhere(b'acct-A'), [], 'no stored copy of A anywhere')
        # Remove (an account the seats aren't using) takes every copy too.
        b.use(B['accountId']); (pool / 'saved-a.json').write_bytes(a_bytes)
        self.as_account('acct-A', 'a@example.invalid'); A2 = self.approve(b)   # A back, waiting in the pool (B is the agents')
        self.assertFalse(self.ids(b)[A2['accountId']]['active'])
        b.remove(A2['accountId'])
        self.assertEqual(self.everywhere(b'acct-A'), [], "no copy of A left after Remove")

    def test_a_copy_that_lives_outside_the_pool_or_cant_be_read_makes_the_sign_out_INCOMPLETE_with_a_record(self):
        b = self.box(); self.as_account('acct-A', 'a@example.invalid'); A = self.approve(b)
        pool = b._pool(); a_bytes = (pool / f"{A['accountId']}.json").read_bytes()
        outside = self.tmp / 'elsewhere.json'; outside.write_bytes(a_bytes)
        os.link(outside, pool / 'linked-in.json')        # the same file has a name outside the pool
        (pool / 'torn.json').write_bytes(b'{"tokens": ')  # can't be told: maybe a copy
        out = b.signout(A['accountId'])['signedOut']
        self.assertEqual((out['kept'], out['unchecked'], out['complete']), (1, 1, False), 'never "signed out" with a copy left')
        self.assertTrue(outside.exists(), 'a file outside the pool is never removed from here')
        rec = b._meta()['_signedOut'][A['accountId']]
        self.assertEqual((rec['complete'], rec['kept'], rec['unchecked'], rec['provider']), (False, 1, 1, 'codex'), 'and a record says what was left')

    def test_CONTROL_a_core_switch_between_the_read_and_the_unlink_never_deletes_the_new_active_sign_in(self):
        b = self.box(); self.as_account('acct-A', 'a@example.invalid'); A = self.approve(b)
        self.as_account('acct-B', 'b@example.invalid'); B = self.approve(b)
        codex = Path(self.homes['codex_home']); b_bytes = (b._pool() / f"{B['accountId']}.json").read_bytes()
        real_active = b._active
        def active_then_switch():
            got = real_active(); (codex / 'auth.json').write_bytes(b_bytes); return got   # the switch lands just after the read
        b._active = active_then_switch
        out = b.signout(A['accountId'])['signedOut']; b._active = real_active
        self.assertEqual((out['wasActive'], out['removedActive']), (True, False))
        self.assertEqual((codex / 'auth.json').read_bytes(), b_bytes, "B's sign-in is untouched")
        self.assertEqual(self.everywhere(b'acct-A'), [], "and A's copies are still all gone")

    def test_open_sign_ins_for_that_account_are_ended_and_their_scratch_homes_removed(self):
        b = self.box(); self.as_account('acct-A', 'a@example.invalid'); A = self.approve(b)
        v = self.approve(b, mode='reauth', account=A['accountId'], check=False)   # approved, its scratch holds A's login, not checked
        sc = b._scratch(v['attemptId'])
        out = b.signout(A['accountId'])['signedOut']
        self.assertEqual(out['attemptsEnded'], 1)
        self.assertEqual(b._get(v['attemptId'])['status'], 'canceled'); self.assertFalse(sc.exists(), 'its scratch home (a full login) is gone')
        b.advance(v['attemptId'])
        self.assertEqual((self.ids(b), self.everywhere(b'acct-A')), ({}, []), 'and nothing puts A back')

    def test_a_login_a_running_agent_writes_back_reads_as_come_back_and_a_new_sign_in_clears_it(self):
        b = self.box(); self.as_account('acct-A', 'a@example.invalid'); A = self.approve(b)
        a_bytes = (Path(self.homes['codex_home']) / 'auth.json').read_bytes()
        b.signout(A['accountId'])
        (Path(self.homes['codex_home']) / 'auth.json').write_bytes(a_bytes)   # an agent that was still running renewed it
        acc = self.ids(b)[A['accountId']]
        self.assertTrue(acc['active']); self.assertTrue(acc['cameBack']); self.assertTrue(acc['signedOutAt'])
        b.signout(A['accountId'])
        self.as_account('acct-A', 'a@example.invalid'); self.approve(b)
        self.assertNotIn('cameBack', self.ids(b)[A['accountId']], 'signed in again on this page: not "came back"')

    def test_sign_out_of_a_sign_in_that_isnt_a_pool_account(self):
        codex = Path(self.homes['codex_home']); codex.mkdir(parents=True, exist_ok=True)
        (codex / 'auth.json').write_text('{"OPENAI_API_KEY": "invented-key"}')
        b = self.box(); self.assertTrue(b.other_active())
        out = b.signout_other('codex')['signedOut']
        self.assertEqual((out['other'], out['removedActive']), (True, True)); self.assertFalse((codex / 'auth.json').exists())
        with self.assertRaises(FAC.Refused) as e: b.signout_other('codex')
        self.assertEqual(e.exception.code, 404)

    def test_a_crashed_write_beside_the_agents_sign_in_is_a_copy_too(self):
        b = self.box(); self.as_account('acct-A', 'a@example.invalid'); A = self.approve(b)
        codex = Path(self.homes['codex_home']); a_bytes = (codex / 'auth.json').read_bytes()
        (codex / '.auth.json.4242.abcdef.tmp').write_bytes(a_bytes)   # a crashed use / _place / _promote
        out = b.signout(A['accountId'])['signedOut']
        self.assertTrue(out['complete']); self.assertFalse((codex / '.auth.json.4242.abcdef.tmp').exists())
        self.assertEqual(self.everywhere(b'acct-A'), [])

    def test_a_saved_api_key_login_is_not_a_copy_and_never_makes_a_sign_out_incomplete(self):
        b = self.box(); self.as_account('acct-A', 'a@example.invalid'); A = self.approve(b)
        (b._pool() / 'before-switch-20000101T070000000Z.json').write_text('{"OPENAI_API_KEY": "invented-key"}')   # Core's backup of a key login
        out = b.signout(A['accountId'])['signedOut']
        self.assertEqual((out['unchecked'], out['complete']), (0, True), 'a readable non-login is not "a copy that couldn\'t be removed"')
        self.assertTrue((b._pool() / 'before-switch-20000101T070000000Z.json').exists(), 'and it is not ours to remove')

    def test_a_symlinked_sign_in_is_removed_as_a_name_and_still_active_is_said_as_such(self):
        b = self.box(); self.as_account('acct-A', 'a@example.invalid'); A = self.approve(b)
        codex = Path(self.homes['codex_home']); a_bytes = (codex / 'auth.json').read_bytes()
        outside = self.tmp / 'agents-auth.json'; outside.write_bytes(a_bytes)
        (codex / 'auth.json').unlink(); os.symlink(outside, codex / 'auth.json')   # the agents' sign-in is a link to a file elsewhere
        out = b.signout(A['accountId'])['signedOut']
        self.assertEqual((out['removedActive'], out['stillActive']), (True, False), 'the link (a name) goes')
        self.assertFalse(os.path.lexists(codex / 'auth.json')); self.assertTrue(outside.exists(), 'never a file outside')
        self.assertEqual((out['kept'], out['complete']), (1, False), "The file it named still holds A outside the pool: INCOMPLETE")
        # A link whose target is INSIDE the pool: the scan removes the target, so nothing is kept.
        self.as_account('acct-A', 'a@example.invalid'); A3 = self.approve(b)
        (codex / 'auth.json').unlink(); os.symlink(b._pool() / f"{A3['accountId']}.json", codex / 'auth.json')
        out3 = b.signout(A3['accountId'])['signedOut']
        self.assertEqual((out3['removedActive'], out3['kept'], out3['complete']), (True, 0, True))
        # Still active: a refresh landing between the read and the unlink keeps it; the answer says still signed in, no copy count.
        self.as_account('acct-A', 'a@example.invalid'); A2 = self.approve(b)
        real = b._remove_active_if
        b._remove_active_if = lambda path, same, hold=None: False if path == codex / 'auth.json' else real(path, same, hold)   # only the active refresh wins; pool cleanup still runs
        out = b.signout(A2['accountId'])['signedOut']; b._remove_active_if = real
        self.assertEqual((out['stillActive'], out['complete'], out['kept']), (True, False, 0))

    def test_a_login_that_came_back_is_never_re_saved_and_only_a_sign_in_here_clears_its_record(self):
        b = self.box(); self.as_account('acct-A', 'a@example.invalid'); A = self.approve(b)
        self.as_account('acct-B', 'b@example.invalid'); B = self.approve(b)
        codex = Path(self.homes['codex_home']); a_bytes = (codex / 'auth.json').read_bytes()
        b.signout(A['accountId'])
        (codex / 'auth.json').write_bytes(a_bytes)   # a running agent renewed A
        b.use(B['accountId'])                         # Use keeps the active account's tokens first: never for a signed-out one
        self.assertNotIn(f"{A['accountId']}.json", self.pool(b)); self.assertIn(A['accountId'], b._meta()['_signedOut'])
        self.as_account('acct-A', 'a@example.invalid'); self.approve(b)   # signed in again on this page
        self.assertNotIn(A['accountId'], b._meta().get('_signedOut') or {})

    def test_the_page_knows_a_missing_sign_in_is_its_own_sign_out(self):
        b = self.box(); self.as_account('acct-A', 'a@example.invalid'); A = self.approve(b)
        self.as_account('acct-B', 'b@example.invalid'); self.approve(b)
        self.assertFalse(b.signed_out_here('codex'))
        b.signout(A['accountId'])
        self.assertTrue(b.signed_out_here('codex')); self.assertFalse(b.signed_out_here('claude'))

    def test_CONTROL_a_fifo_in_the_pool_never_hangs_the_sign_out(self):
        b = self.box(); self.as_account('acct-A', 'a@example.invalid'); A = self.approve(b)
        os.mkfifo(b._pool() / 'odd.json')
        t = time.time(); out = b.signout(A['accountId'])['signedOut']
        self.assertLess(time.time() - t, 10); self.assertTrue(out['complete'])

    def test_CONTROL_sign_out_never_touches_a_sign_in_that_isnt_a_pool_account(self):
        codex = Path(self.homes['codex_home']); codex.mkdir(parents=True, exist_ok=True)
        (codex / 'auth.json').write_text('{"OPENAI_API_KEY": "invented-key"}')
        b = self.box(); self.as_account('acct-A', 'a@example.invalid'); A = self.approve(b)
        self.assertFalse(self.ids(b)[A['accountId']]['active'])
        out = b.signout(A['accountId'])
        self.assertEqual((out['signedOut']['wasActive'], out['signedOut']['removedActive']), (False, False))
        self.assertEqual((codex / 'auth.json').read_text(), '{"OPENAI_API_KEY": "invented-key"}', 'the API-key sign-in is left as it was')
        self.assertEqual(self.everywhere(b'acct-A'), [])

    # A login identifies one person in one workspace, including during sign-out.
    @staticmethod
    def login(ws, email, person, token='saved'):
        """Codex auth.json bytes as Codex writes them: tokens.account_id is the WORKSPACE, the id_token names the person ('-': none)."""
        b64 = lambda o: __import__('base64').urlsafe_b64encode(json.dumps(o).encode()).decode().rstrip('=')
        claims = {'email': email, **({} if person == '-' else {'https://api.openai.com/auth': {'chatgpt_user_id': person}})}
        return json.dumps({'auth_mode': 'chatgpt', 'tokens': {'account_id': ws, 'id_token': b64({'alg': 'none'}) + '.' + b64(claims) + '.sig', 'invented': token}}).encode()

    def test_two_people_in_one_team_workspace_are_two_accounts_and_signing_one_out_keeps_the_other(self):
        b = self.box(); self.as_account('ws-team', 'p@example.invalid', 'user-P'); P = self.approve(b)
        self.as_account('ws-team', 'q@example.invalid', 'user-Q'); Q = self.approve(b)
        self.assertNotEqual(P['accountId'], Q['accountId'], "a teammate's sign-in is added beside, never over")
        self.assertEqual(set(self.ids(b)), {P['accountId'], Q['accountId']})
        pool = b._pool(); q_bytes = (pool / f"{Q['accountId']}.json").read_bytes()
        (pool / 'before-switch-20000101T120000000Z.json').write_bytes(self.login('ws-team', 'p@example.invalid', 'user-P', 'refreshed'))   # P refreshed: P's
        (pool / 'before-switch-20000101T120100000Z.json').write_bytes(q_bytes)                                                       # Q's: kept
        out = b.signout(P['accountId'])['signedOut']
        self.assertEqual((out['copies'], out['kept'], out['unchecked'], out['unsure'], out['complete']), (2, 0, 0, 0, True))   # pool names; the agents' sign-in is removedActive
        self.assertEqual(sorted(p.name for p in pool.iterdir()), sorted([f"{Q['accountId']}.json", 'before-switch-20000101T120100000Z.json']), "Q's stay")
        self.assertEqual((pool / f"{Q['accountId']}.json").read_bytes(), q_bytes)

    def test_one_person_in_two_workspaces_is_two_accounts(self):
        b = self.box(); self.as_account('ws-one', 'p@example.invalid', 'user-P'); A = self.approve(b)
        self.as_account('ws-two', 'p@example.invalid', 'user-P'); B = self.approve(b)
        self.assertNotEqual(A['accountId'], B['accountId'])
        b.signout(A['accountId'])
        self.assertEqual(set(self.ids(b)), {B['accountId']}, "the other workspace's sign-in stays")

    def test_a_login_with_no_person_takes_only_its_exact_copies_and_keeps_the_workspaces_others_as_unsure(self):
        b = self.box(); self.as_account('ws-team', 'old@example.invalid', '-'); O = self.approve(b)
        self.assertEqual(O['accountId'], BS.codex_id('ws-team', None), 'no person: the workspace id, as in legacy workspace-only records')
        self.as_account('ws-team', 'q@example.invalid', 'user-Q'); Q = self.approve(b)
        pool = b._pool(); o_bytes = (pool / f"{O['accountId']}.json").read_bytes()
        (pool / 'exact.json').write_bytes(o_bytes)                                                               # byte-identical: goes
        (pool / 'nobody.json').write_bytes(self.login('ws-team', 'old@example.invalid', '-', 'refreshed'))      # can't be told apart
        out = b.signout(O['accountId'])['signedOut']
        self.assertEqual((out['removedActive'], out['copies'], out['unsure'], out['complete']), (True, 2, 2, False), 'kept, and said, never "signed out"')
        self.assertTrue((pool / 'nobody.json').exists()); self.assertTrue((pool / f"{Q['accountId']}.json").exists(), "Q's sign-in is kept")
        rec = b._meta()['_signedOut'][O['accountId']]
        self.assertEqual(rec['unsureNames'], sorted(['nobody.json', f"{Q['accountId']}.json"]), 'the names, never the content')

    def test_reversed_a_same_workspace_login_with_no_person_is_kept_as_unsure(self):
        b = self.box(); self.as_account('ws-team', 'p@example.invalid', 'user-P'); P = self.approve(b)
        (b._pool() / 'old.json').write_bytes(self.login('ws-team', 'old@example.invalid', '-'))
        out = b.signout(P['accountId'])['signedOut']
        self.assertEqual((out['unsure'], out['complete']), (1, False)); self.assertTrue((b._pool() / 'old.json').exists())

    def test_json_that_is_no_login_is_unchecked_and_any_name_that_holds_the_login_goes(self):
        b = self.box(); self.as_account('acct-A', 'a@example.invalid'); A = self.approve(b)
        pool = b._pool(); a_bytes = (pool / f"{A['accountId']}.json").read_bytes()
        (pool / 'settings.json').write_text('{"theme": "dark"}')   # neither a ChatGPT login nor a key: can't be told
        (pool / 'work.bak').write_bytes(a_bytes)                    # a copy under a name with no .json
        (pool / 'NOTES').write_text('not json')                     # a stray file that isn't JSON at all: not counted
        out = b.signout(A['accountId'])['signedOut']
        self.assertEqual((out['unchecked'], out['complete']), (1, False))
        self.assertFalse((pool / 'work.bak').exists()); self.assertTrue((pool / 'NOTES').exists()); self.assertTrue((pool / 'settings.json').exists())
        self.assertEqual(b._meta()['_signedOut'][A['accountId']]['uncheckedNames'], ['settings.json'])

    def test_the_rescans_count_an_unchecked_name_once(self):
        b = self.box(); self.as_account('acct-A', 'a@example.invalid'); A = self.approve(b)
        (b._pool() / 'torn.json').write_bytes(b'{"tokens": ')
        out = b.signout(A['accountId'])['signedOut']
        self.assertEqual(out['unchecked'], 1, 'seen by every pass, counted once')

    def test_a_legacy_workspace_only_pool_is_renamed_to_the_persons_id_with_its_record(self):
        codex = Path(self.homes['codex_home']); pool = codex / 'auth-profiles'; pool.mkdir(parents=True, exist_ok=True)
        p_bytes = self.login('ws-team', 'p@example.invalid', 'user-P'); old, new = BS.codex_id('ws-team', None), BS.codex_id('ws-team', 'user-P')
        (pool / f'{old}.json').write_bytes(p_bytes); (codex / 'auth.json').write_bytes(p_bytes)
        b = self.box(); b._put(json.dumps({old: {'label': 'p@example.invalid', 'addedBy': 'first@example.invalid', 'addedAt': '2000-01-01T00:00:00Z'}}).encode(), b.home / 'accounts.json')
        b.tidy()
        self.assertEqual(self.pool(b), [f'{new}.json']); acc = self.ids(b)
        self.assertEqual((list(acc), acc[new]['addedBy'], acc[new]['active']), ([new], 'first@example.invalid', True), 'its record moved with it')
        self.as_account('ws-team', 'q@example.invalid', 'user-Q'); Q = self.approve(b)
        self.assertEqual(set(self.ids(b)), {new, Q['accountId']}, "a teammate's later sign-in is added beside it")

    def test_a_legacy_sign_out_record_still_counts_for_that_workspaces_login_after_the_rename(self):
        # Legacy records signed out by workspace (removing every person's copy there). A login of that workspace that comes back is still
        # "signed out here": never re-saved, and said as came back.
        codex = Path(self.homes['codex_home']); codex.mkdir(parents=True, exist_ok=True)
        old, new = BS.codex_id('ws-team', None), BS.codex_id('ws-team', 'user-P')
        b = self.box(); b._put(json.dumps({'_signedOut': {old: {'provider': 'codex', 'at': '2000-01-01T00:00:00Z', 'complete': True}}}).encode(), b.home / 'accounts.json')
        (codex / 'auth.json').write_bytes(self.login('ws-team', 'p@example.invalid', 'user-P', 'renewed'))   # came back
        b.tidy()
        self.assertTrue(self.ids(b)[new]['cameBack'])
        self.as_account('acct-B', 'b@example.invalid'); B = self.approve(b); b.use(B['accountId'])
        self.assertNotIn(f'{new}.json', self.pool(b), 'never re-saved by Use')
        self.as_account('ws-team', 'p@example.invalid', 'user-P'); self.approve(b)   # signed in again here
        b.tidy(); self.assertNotIn(new, b._meta().get('_signedOut') or {}, 'and the rename never brings the record back')

    def _migration_with_existing_person_profile(self, same_bytes):
        codex = Path(self.homes['codex_home']); pool = codex / 'auth-profiles'; pool.mkdir(parents=True, exist_ok=True)
        old, new = BS.codex_id('ws-team', None), BS.codex_id('ws-team', 'user-P')
        before = self.login('ws-team', 'p@example.invalid', 'user-P', 'before-upgrade')
        current = before if same_bytes else self.login('ws-team', 'p@example.invalid', 'user-P', 'newer-refresh')
        (pool / f'{old}.json').write_bytes(before); (pool / f'{new}.json').write_bytes(current)
        b = self.box(); b._put(json.dumps({old: {'addedBy': 'first@example.invalid'}, new: {'label': 'p@example.invalid'}}).encode(), b.home / 'accounts.json')
        b.tidy()
        self.assertEqual(set(self.ids(b)), {new}, 'one usable person row, never a stale workspace-only row')
        self.assertEqual((pool / f'{new}.json').read_bytes(), current, 'never replace the existing person profile')
        self.assertIn(before, [p.read_bytes() for p in pool.iterdir()], 'the old bytes stay recoverable too')
        self.assertEqual(self.ids(b)[new]['addedBy'], 'first@example.invalid', 'metadata follows its person')
        b.use(new); self.assertEqual((codex / 'auth.json').read_bytes(), current)
        self.assertTrue(b.signout(new)['signedOut']['complete'])
        self.assertEqual(list(pool.iterdir()), [], 'sign-out takes the migration copy as well')

    def test_migration_when_the_person_profile_already_exists_with_identical_bytes(self):
        self._migration_with_existing_person_profile(True)

    def test_migration_when_the_person_profile_already_has_a_newer_refresh(self):
        self._migration_with_existing_person_profile(False)

    # A login with no person, an unreadable copy and legacy records.
    def test_a_second_person_less_sign_in_in_the_workspace_never_replaces_the_first(self):
        b = self.box(); self.as_account('ws-team', 'a@example.invalid', '-'); A = self.approve(b)
        codex = Path(self.homes['codex_home']); a_bytes = self.auth_bytes()
        self.as_account('ws-team', 'b@example.invalid', '-'); B = self.approve(b)
        self.assertEqual((B['status'], B['reason'], B['ambiguous']), ('failed', 'signed_in_as_other_account', True), "can't be told apart: not saved")
        self.assertEqual(((b._pool() / f"{A['accountId']}.json").read_bytes(), (codex / 'auth.json').read_bytes()), (a_bytes, a_bytes), "A's profile and the agents' sign-in are A's")
        self.as_account('ws-team', 'a@example.invalid', '-'); same = self.approve(b, mode='reauth', account=A['accountId'])
        self.assertEqual(same['status'], 'verified', 'the very same login again is no conflict')
        b2 = self.box(FIXTURE_TOKEN='renewed')   # the same home; its login writes new tokens
        R = self.approve(b2, mode='reauth', account=A['accountId'])
        self.assertEqual((R['status'], R['ambiguous']), ('failed', True), 'a person-less re-authentication with new bytes is refused too')
        self.assertEqual(self.auth_bytes(), a_bytes)

    def test_cleanup_has_one_anchor_and_a_person_less_profile_that_differs_is_kept(self):
        b = self.box(); self.as_account('ws-team', 'a@example.invalid', '-'); A = self.approve(b)
        codex = Path(self.homes['codex_home']); pool = b._pool()
        other = self.login('ws-team', 'b@example.invalid', '-', 'teammate')   # a person-less teammate, switched in by Core
        (codex / 'auth.json').write_bytes(other)
        self.as_account('acct-C', 'c@example.invalid'); C = self.approve(b)    # C waits in the pool
        b.use(C['accountId'])                                                   # Use keeps the agents' bytes first: never over A's profile
        self.assertNotEqual((pool / f"{A['accountId']}.json").read_bytes(), other, "A's profile is never written over")
        self.assertEqual([q.read_bytes() for q in pool.glob(f".unsure-{A['accountId']}-*.json")], [other], "and the teammate's login isn't lost")
        out = b.signout(A['accountId'])['signedOut']
        self.assertEqual((out['copies'], out['unsure'], out['complete']), (1, 1, False), "A's own profile goes; the teammate's is kept and said")
        self.assertEqual([q.read_bytes() for q in pool.glob('.unsure-*.json')], [other])

    def test_with_no_anchor_nothing_person_less_is_taken(self):
        b = self.box(); pool = b._pool(); pool.mkdir(parents=True, exist_ok=True)
        aid = BS.codex_id('ws-team', None)
        (pool / 'before-switch-1.json').write_bytes(self.login('ws-team', 'a@example.invalid', '-'))
        (pool / 'before-switch-2.json').write_bytes(self.login('ws-team', 'b@example.invalid', '-'))
        b._set_meta(aid, label='a@example.invalid')
        out = b.signout(aid)['signedOut']
        self.assertEqual((out['copies'], out['unsure'], out['complete']), (0, 2, False))
        self.assertEqual(len(list(pool.glob('before-switch-*.json'))), 2, 'only backups: none of them is known to be this account')

    def test_an_unreadable_or_oversize_copy_is_unchecked_whatever_its_name(self):
        b = self.box(); self.as_account('acct-A', 'a@example.invalid'); A = self.approve(b)
        pool = b._pool(); a_bytes = (pool / f"{A['accountId']}.json").read_bytes()
        (pool / 'work.bak').write_bytes(a_bytes); (pool / 'work.bak').chmod(0o000)
        (pool / 'big.bak').write_bytes(b'x' * ((1 << 20) + 10))
        try: out = b.signout(A['accountId'])['signedOut']
        finally: (pool / 'work.bak').chmod(0o600)
        self.assertEqual((out['unchecked'], out['complete']), (2, False), 'never "signed out" past a copy it could not read')
        self.assertEqual(b._meta()['_signedOut'][A['accountId']]['uncheckedNames'], ['big.bak', 'work.bak'])

    def test_a_legacy_record_is_never_copied_onto_a_person_who_signed_in_here(self):
        old = BS.codex_id('ws-team', None)
        b = self.box(); b._put(json.dumps({'_signedOut': {old: {'provider': 'codex', 'at': '2000-01-01T00:00:00Z', 'complete': True}}}).encode(), b.home / 'accounts.json')
        self.as_account('ws-team', 'p@example.invalid', 'user-P'); P = self.approve(b)   # signed in again on this page
        b.tidy()
        self.assertNotIn(P['accountId'], b._meta()['_signedOut']); self.assertNotIn('cameBack', self.ids(b)[P['accountId']])
        codex = Path(self.homes['codex_home']); refreshed = self.login('ws-team', 'p@example.invalid', 'user-P', 'refreshed')
        (codex / 'auth.json').write_bytes(refreshed)                                     # Codex refreshed P's tokens
        self.as_account('acct-B', 'b@example.invalid'); B = self.approve(b); b.use(B['accountId'])
        self.assertEqual((b._pool() / f"{P['accountId']}.json").read_bytes(), refreshed, "P's refreshed tokens are kept by Use")

    def test_signed_out_here_only_while_this_pages_sign_out_is_why_the_sign_in_is_missing(self):
        b = self.box(); self.as_account('acct-A', 'a@example.invalid'); A = self.approve(b)
        self.as_account('acct-B', 'b@example.invalid'); B = self.approve(b)
        codex = Path(self.homes['codex_home']); b_bytes = (b._pool() / f"{B['accountId']}.json").read_bytes()
        self.assertFalse(b.signed_out_here('codex'))
        b.signout(A['accountId']); self.assertTrue(b.signed_out_here('codex'))
        (codex / 'auth.json').write_bytes(b_bytes)   # Core's switch to B
        b.tidy(); (codex / 'auth.json').unlink()      # then /logout in a terminal
        self.assertFalse(b.signed_out_here('codex'), 'a sign-in ended elsewhere is never put back by Use')
        self.as_account('acct-A', 'a@example.invalid'); A2 = self.approve(b); b.signout(A2['accountId'])   # nothing active: A2 became the agents'
        self.assertTrue(b.signed_out_here('codex')); b.use(B['accountId']); self.assertFalse(b.signed_out_here('codex'), 'Use clears it')

    def test_signing_out_an_api_key_takes_its_exact_copies_and_leaves_a_record(self):
        codex = Path(self.homes['codex_home']); codex.mkdir(parents=True, exist_ok=True); pool = codex / 'auth-profiles'; pool.mkdir()
        key = json.dumps({'OPENAI_API_KEY': 'invented-key'}).encode()
        (codex / 'auth.json').write_bytes(key); (pool / 'before-switch-1.json').write_bytes(key)
        (pool / 'other-key.json').write_text('{"OPENAI_API_KEY": "another-invented-key"}')
        b = self.box(); self.assertEqual(b.other_kind(), 'key')
        out = b.signout_other('codex')['signedOut']
        self.assertEqual((out['removedActive'], out['copies'], out['complete']), (True, 1, True))
        self.assertEqual(sorted(p.name for p in pool.iterdir()), ['other-key.json'], 'another key is not this login')
        self.assertTrue(b._meta()['_signedOut']['other-codex']['complete']); self.assertTrue(b.signed_out_here('codex'))

    def test_a_codex_sign_in_that_isnt_a_login_is_never_removed(self):
        codex = Path(self.homes['codex_home']); codex.mkdir(parents=True, exist_ok=True); (codex / 'auth.json').write_bytes(b'not json at all')
        b = self.box(); self.assertEqual(b.other_kind(), 'unreadable')
        with self.assertRaises(FAC.Refused) as e: b.signout_other('codex')
        self.assertEqual(e.exception.code, 409); self.assertEqual((codex / 'auth.json').read_bytes(), b'not json at all')

    def test_a_tmux_that_doesnt_answer_never_stops_a_sign_out_half_way(self):
        b = self.box(); self.as_account('acct-A', 'a@example.invalid'); A = self.approve(b)
        v = self.approve(b, mode='reauth', account=A['accountId'], check=False)
        def slow(pane): raise subprocess.TimeoutExpired('tmux', 10)
        real = b._end; b._end = slow
        out = b.signout(A['accountId'])['signedOut']; b._end = real
        self.assertEqual((out['attemptsEnded'], out['complete']), (1, True)); self.assertEqual(b._get(v['attemptId'])['status'], 'canceled')
        b._end(b._get(v['attemptId']).get('pane'))

    def test_remove_takes_every_copy_ends_its_sign_ins_and_answers_what_it_left(self):
        b = self.box(); self.as_account('acct-A', 'a@example.invalid'); A = self.approve(b)
        self.as_account('acct-B', 'b@example.invalid'); B = self.approve(b); b.use(B['accountId'])
        pool = b._pool(); (pool / 'saved-a.json').write_bytes((pool / f"{A['accountId']}.json").read_bytes()); (pool / 'torn.json').write_bytes(b'{')
        v = self.approve(b, mode='reauth', account=A['accountId'], check=False)
        out = b.remove(A['accountId'])['removed']
        self.assertEqual((out['copies'], out['unchecked'], out['attemptsEnded'], out['complete']), (2, 1, 1, False))
        self.assertEqual(b._get(v['attemptId'])['status'], 'canceled')


class ClaudePool(Case):
    """Claude accounts are a pool too (the same model as Codex): the login runs in its own scratch CLAUDE_CONFIG_DIR; adding keeps
    every account; signing in again must be the same account; Use keeps the current account's newest tokens and every other
    setting; Remove spares the agents' account; a sign-in that is there but isn't a pool account is never replaced."""
    def as_account(self, uuid, email):
        self.fx.mkdir(parents=True, exist_ok=True); (self.fx / 'claude-account.txt').write_text(f'{uuid} {email}')

    def approve(self, b, mode='add', account=None, by=None, code='AUTHCODE'):
        v = b.start('claude', mode=mode, account=account, by=by)
        return b.submit(v['attemptId'], f"{code}#{FAC._url_state(v['link'])}")['attempt']

    def cdir(self): return Path(self.homes['claude_config_dir'])
    def ids(self, b): return {a['accountId']: a for a in b.accounts('claude')}
    def agents(self): return json.loads((self.cdir() / '.claude.json').read_text())['oauthAccount']['emailAddress']

    def test_adding_keeps_the_agents_account_and_every_other_and_their_settings(self):
        self.cdir().mkdir(parents=True, exist_ok=True); (self.cdir() / '.claude.json').write_text(json.dumps({'theme': 'dark', 'projects': {'x': 1}}))
        b = self.box(); self.as_account('uuid-A', 'a@example.invalid'); A = self.approve(b, by='first@example.invalid')
        self.assertEqual((A['status'], A['account']), ('verified', 'a@example.invalid'))
        self.as_account('uuid-B', 'b@example.invalid'); B = self.approve(b, by='second@example.invalid')
        self.assertEqual(B['status'], 'verified')
        acc = self.ids(b)
        self.assertEqual(set(acc), {A['accountId'], B['accountId']}); self.assertTrue(acc[A['accountId']]['active']); self.assertFalse(acc[B['accountId']]['active'])
        self.assertEqual((acc[A['accountId']]['addedBy'], acc[B['accountId']]['addedBy']), ('first@example.invalid', 'second@example.invalid'))
        self.assertEqual(self.agents(), 'a@example.invalid', "the agents' sign-in stays A")
        conf = json.loads((self.cdir() / '.claude.json').read_text()); self.assertEqual((conf['theme'], conf['projects']), ('dark', {'x': 1}), 'every other setting kept')
        for p in b._cpool().glob('*.json'): self.assertEqual(oct(p.stat().st_mode & 0o777), oct(0o600))
        self.assertEqual(oct((self.cdir() / '.credentials.json').stat().st_mode & 0o777), oct(0o600))
        self.assertEqual(list((b.home / 'claude-login').iterdir()), [], 'no scratch copy of a sign-in is kept')

    def test_CONTROL_a_failed_or_wrong_account_sign_in_again_changes_nothing(self):
        b = self.box(); self.as_account('uuid-A', 'a@example.invalid'); A = self.approve(b)
        before = ((self.cdir() / '.credentials.json').read_bytes(), sorted(p.name for p in b._cpool().iterdir()))
        r = self.approve(b, code='BADCODE'); self.assertEqual((r['status'], r['reason']), ('failed', 'code_rejected'))
        self.as_account('uuid-B', 'b@example.invalid')
        r = self.approve(b, mode='reauth', account=A['accountId'])
        self.assertEqual((r['status'], r['reason'], r['account']), ('failed', 'signed_in_as_other_account', 'b@example.invalid'))
        self.assertEqual(((self.cdir() / '.credentials.json').read_bytes(), sorted(p.name for p in b._cpool().iterdir())), before)
        self.as_account('uuid-A', 'a@example.invalid'); self.assertEqual(self.approve(b, mode='reauth', account=A['accountId'])['status'], 'verified')
        self.assertNotEqual((self.cdir() / '.credentials.json').read_bytes(), before[0], 'signing in again as A renews its sign-in')

    def test_use_keeps_the_current_accounts_newest_tokens_and_removing_spares_the_agents_account(self):
        b = self.box(); self.as_account('uuid-A', 'a@example.invalid'); A = self.approve(b)
        self.as_account('uuid-B', 'b@example.invalid'); B = self.approve(b)
        (self.cdir() / '.credentials.json').write_text('{"claudeAiOauth": {"accessToken": "A-refreshed"}}')   # Claude refreshed A
        out = b.use(B['accountId']); self.assertEqual(out['note'], BS.TIMING)
        self.assertEqual(self.agents(), 'b@example.invalid'); self.assertTrue(self.ids(b)[B['accountId']]['active'])
        self.assertIn('A-refreshed', json.loads((b._cpool() / f"{A['accountId']}.json").read_text())['credentials'], "A's newest tokens were kept")
        with self.assertRaises(FAC.Refused) as e: b.remove(B['accountId'])
        self.assertEqual(e.exception.code, 409)
        b.use(A['accountId']); self.assertIn('A-refreshed', (self.cdir() / '.credentials.json').read_text(), 'switching back restores them')
        b.remove(B['accountId']); self.assertEqual(set(self.ids(b)), {A['accountId']})
        with self.assertRaises(FAC.Refused) as e: b.use(B['accountId'])
        self.assertEqual(e.exception.code, 404)

    def test_CONTROL_a_sign_in_that_is_there_but_not_a_pool_account_is_never_replaced(self):
        self.cdir().mkdir(parents=True, exist_ok=True); f = self.cdir() / '.credentials.json'
        f.write_text('{"invented": "a sign-in with no account in the config"}')
        b = self.box(); self.assertTrue(b.claude_other_active())
        self.as_account('uuid-N', 'n@example.invalid'); r = self.approve(b)
        self.assertEqual(r['status'], 'verified'); self.assertFalse(self.ids(b)[r['accountId']]['active'])
        with self.assertRaises(FAC.Refused) as e: b.use(r['accountId'])
        self.assertEqual(e.exception.code, 409)
        self.assertEqual(f.read_text(), '{"invented": "a sign-in with no account in the config"}'); self.assertFalse((self.cdir() / '.claude.json').exists())

    def test_CONTROL_a_locked_claude_config_changes_nothing(self):
        b = self.box(); self.as_account('uuid-A', 'a@example.invalid'); A = self.approve(b)
        self.as_account('uuid-B', 'b@example.invalid'); B = self.approve(b)
        lock = Path(str((self.cdir() / '.claude.json').resolve()) + '.lock'); lock.mkdir()   # a running Claude is writing its config
        before = ((self.cdir() / '.claude.json').read_bytes(), (self.cdir() / '.credentials.json').read_bytes())
        t = time.time()
        with self.assertRaises(FAC.Refused) as e: b.use(B['accountId'])
        self.assertEqual(e.exception.code, 409); self.assertGreaterEqual(time.time() - t, 9)
        self.assertEqual(((self.cdir() / '.claude.json').read_bytes(), (self.cdir() / '.credentials.json').read_bytes()), before)
        self.assertTrue(lock.is_dir(), "the CLI's lock is never removed from here"); lock.rmdir()


    def test_sign_out_removes_every_copy_of_the_agents_claude_account_and_keeps_every_other_setting(self):
        self.cdir().mkdir(parents=True, exist_ok=True); (self.cdir() / '.claude.json').write_text(json.dumps({'theme': 'dark', 'projects': {'x': 1}}))
        b = self.box(); self.as_account('uuid-A', 'a@example.invalid'); A = self.approve(b)
        self.as_account('uuid-B', 'b@example.invalid'); B = self.approve(b)
        token = json.loads((self.cdir() / '.credentials.json').read_text())['claudeAiOauth']['accessToken'].encode()
        out = b.signout(A['accountId'])
        so = out['signedOut']
        self.assertEqual((so['provider'], so['wasActive'], so['label'], so['removedActive'], so['complete']), ('claude', True, 'a@example.invalid', True, True))
        self.assertFalse((self.cdir() / '.credentials.json').exists(), "the agents' sign-in is gone")
        conf = json.loads((self.cdir() / '.claude.json').read_text())
        self.assertNotIn('oauthAccount', conf); self.assertEqual((conf['theme'], conf['projects']), ('dark', {'x': 1}), 'every other setting kept')
        left = [str(f) for f in self.tmp.rglob('*') if f.is_file() and not f.is_symlink() and self.fx not in f.parents and token in f.read_bytes()]
        self.assertEqual(left, [], 'no stored copy of that login remains anywhere')
        self.assertEqual(set(self.ids(b)), {B['accountId']})
        with self.assertRaises(FAC.Refused) as e: b.use(A['accountId'])
        self.assertEqual(e.exception.code, 404)

    def test_a_crashed_write_of_claudes_credentials_is_a_copy_too_and_the_config_is_cleared_only_while_it_names_A(self):
        b = self.box(); self.as_account('uuid-A', 'a@example.invalid'); A = self.approve(b)
        creds = (self.cdir() / '.credentials.json').read_text()
        (self.cdir() / '..credentials.json.4242.abcdef.tmp').write_text(creds)                         # A's: a copy
        (self.cdir() / '..credentials.json.4343.abcdef.tmp').write_text('{"claudeAiOauth": {"refreshToken": "someone-else"}}')   # not A's
        out = b.signout(A['accountId'])['signedOut']
        self.assertTrue(out['complete'])
        self.assertFalse((self.cdir() / '..credentials.json.4242.abcdef.tmp').exists())
        self.assertTrue((self.cdir() / '..credentials.json.4343.abcdef.tmp').exists(), "another login's temp file is left")
        # _claude_clear_account never clears an account that isn't A.
        (self.cdir() / '.claude.json').write_text(json.dumps({'oauthAccount': {'accountUuid': 'uuid-B', 'emailAddress': 'b@example.invalid'}, 'theme': 'dark'}))
        self.assertFalse(b._claude_clear_account(self.cdir(), A['accountId']))
        self.assertIn('oauthAccount', json.loads((self.cdir() / '.claude.json').read_text()))

    def test_claudes_remove_takes_every_copy_and_ends_its_sign_ins_as_codexs_does(self):
        b = self.box(); self.as_account('uuid-A', 'a@example.invalid'); A = self.approve(b)
        self.as_account('uuid-B', 'b@example.invalid'); B = self.approve(b); b.use(B['accountId'])
        cpool = self.cdir() / 'auth-profiles'; (cpool / 'saved-a.json').write_bytes((cpool / f"{A['accountId']}.json").read_bytes())
        out = b.remove(A['accountId'])['removed']
        self.assertEqual((out['copies'], out['complete']), (2, True)); self.assertFalse((cpool / 'saved-a.json').exists())
        self.assertEqual(set(self.ids(b)), {B['accountId']})

    def test_claude_signed_out_here_only_while_this_pages_sign_out_is_why_the_sign_in_is_missing(self):
        b = self.box(); self.as_account('uuid-A', 'a@example.invalid'); A = self.approve(b)
        self.as_account('uuid-B', 'b@example.invalid'); B = self.approve(b)
        b.signout(A['accountId']); self.assertTrue(b.signed_out_here('claude')); self.assertFalse(b.signed_out_here('codex'))
        b.use(B['accountId']); self.assertFalse(b.signed_out_here('claude'), 'Use clears it')
        (self.cdir() / '.credentials.json').unlink()   # /logout in a terminal
        self.assertFalse(b.signed_out_here('claude'))

    def test_a_claude_sign_in_with_no_account_in_its_config_can_be_signed_out_too(self):
        # A .credentials.json that came back with no oauthAccount reads as 'other', and no Sign out was offered for it.
        self.cdir().mkdir(parents=True, exist_ok=True); f = self.cdir() / '.credentials.json'
        f.write_text('{"claudeAiOauth": {"accessToken": "invented-came-back"}}')
        b = self.box(); self.assertTrue(b.claude_other_active())
        out = b.signout_other('claude')['signedOut']
        self.assertEqual((out['other'], out['removedActive']), (True, True)); self.assertFalse(f.exists())

    def lock_path(self): return Path(str((self.cdir() / '.claude.json').resolve()) + '.lock')
    def age(self, p, seconds): t = time.time() - seconds; os.utime(p, (t, t))

    def test_a_stale_empty_config_lock_is_taken_over_and_use_succeeds(self):
        b = self.box(); self.as_account('uuid-A', 'a@example.invalid'); A = self.approve(b)
        self.as_account('uuid-B', 'b@example.invalid'); B = self.approve(b)
        lock = self.lock_path(); lock.mkdir(); self.age(lock, BS.CLAUDE_LOCK_STALE_S + 600)   # left by a save that crashed 10 min ago
        t = time.time(); b.use(B['accountId'])
        self.assertLess(time.time() - t, 5, 'a stale lock is taken over, not waited out')
        self.assertEqual(self.agents(), 'b@example.invalid'); self.assertTrue(self.ids(b)[B['accountId']]['active'])
        self.assertFalse(lock.exists(), 'the lock taken over is released after the write')

    def test_CONTROL_a_lock_its_holder_keeps_refreshing_is_never_removed(self):
        b = self.box(); self.as_account('uuid-A', 'a@example.invalid'); A = self.approve(b)
        self.as_account('uuid-B', 'b@example.invalid'); B = self.approve(b)
        lock = self.lock_path(); lock.mkdir(); self.age(lock, BS.CLAUDE_LOCK_STALE_S - 5)   # would turn stale within the wait...
        stop = threading.Event()
        def holder():                                                                      # ...but a live CLI refreshes it
            while not stop.wait(2):
                if lock.is_dir(): os.utime(lock)
        th = threading.Thread(target=holder, daemon=True); th.start()
        before = ((self.cdir() / '.claude.json').read_bytes(), (self.cdir() / '.credentials.json').read_bytes())
        try:
            with self.assertRaises(FAC.Refused) as e: b.use(B['accountId'])
        finally: stop.set(); th.join()
        self.assertEqual(e.exception.code, 409)
        self.assertTrue(lock.is_dir(), 'a live lock is never removed'); lock.rmdir()
        self.assertEqual(((self.cdir() / '.claude.json').read_bytes(), (self.cdir() / '.credentials.json').read_bytes()), before)

    def test_CONTROL_a_stale_lock_that_is_not_empty_is_left_alone_and_waited_out(self):
        b = self.box(); self.as_account('uuid-A', 'a@example.invalid'); A = self.approve(b)
        self.as_account('uuid-B', 'b@example.invalid'); B = self.approve(b)
        lock = self.lock_path(); lock.mkdir(); (lock / 'not-ours').write_text('x'); self.age(lock, BS.CLAUDE_LOCK_STALE_S + 600)
        t = time.time()
        with self.assertRaises(FAC.Refused) as e: b.use(B['accountId'])
        self.assertEqual(e.exception.code, 409); self.assertGreaterEqual(time.time() - t, 9, 'waited like any taken lock (no busy loop)')
        self.assertTrue((lock / 'not-ours').exists(), 'never a recursive delete'); shutil.rmtree(lock)

    def test_a_first_add_is_set_and_a_second_add_is_a_correct_inactive_add(self):
        b = self.box(); self.as_account('uuid-A', 'a@example.invalid'); A = self.approve(b)
        self.assertEqual((A['status'], A['activation']), ('verified', 'set'))
        self.as_account('uuid-B', 'b@example.invalid'); B = self.approve(b)
        self.assertEqual((B['status'], B['activation']), ('verified', 'not_requested'))
        self.assertFalse(self.ids(b)[B['accountId']]['active']); self.assertEqual(self.agents(), 'a@example.invalid')

    def test_a_first_add_that_cannot_be_set_says_so_and_use_then_sets_it(self):
        lock = self.lock_path(); lock.parent.mkdir(parents=True, exist_ok=True); lock.mkdir()   # live (fresh): never taken over
        b = self.box(); self.as_account('uuid-A', 'a@example.invalid'); A = self.approve(b)
        self.assertEqual((A['status'], A['activation']), ('verified', 'failed'), 'saved, but not shown as plain success')
        self.assertFalse(self.ids(b)[A['accountId']]['active']); self.assertFalse((self.cdir() / '.credentials.json').exists())
        self.assertEqual(b.view(b._get(A['attemptId']))['activation'], 'failed', 'the page reads it from the attempt')
        lock.rmdir(); b.use(A['accountId'])
        self.assertTrue(self.ids(b)[A['accountId']]['active']); self.assertEqual(self.agents(), 'a@example.invalid')
        self.assertEqual(b.view(b._get(A['attemptId']))['activation'], 'set', 'Use clears the saved activation warning')

    def test_reauth_with_a_live_lock_keeps_the_old_sign_in_and_the_saved_new_one_until_use_succeeds(self):
        b = self.box(); self.as_account('uuid-A', 'a@example.invalid'); A = self.approve(b)
        before = (self.cdir() / '.credentials.json').read_bytes()
        lock = self.lock_path(); lock.mkdir()
        again = self.approve(b, mode='reauth', account=A['accountId'])
        self.assertEqual((again['status'], again['activation']), ('verified', 'failed'))
        self.assertTrue(self.ids(b)[A['accountId']]['active'], 'the old sign-in is still set, not the new login')
        self.assertEqual((self.cdir() / '.credentials.json').read_bytes(), before)
        saved = json.loads((b._cpool() / f"{A['accountId']}.json").read_text())['credentials']
        self.assertNotEqual(saved.encode(), before, 'the new login was saved separately')
        # A retry while the lock is still held must not overwrite the saved NEW login with the agents' OLD credentials.
        os.utime(lock)
        with self.assertRaises(FAC.Refused) as e: b.use(A['accountId'])
        self.assertEqual(e.exception.code, 409)
        self.assertEqual(json.loads((b._cpool() / f"{A['accountId']}.json").read_text())['credentials'], saved)
        self.assertEqual((self.cdir() / '.credentials.json').read_bytes(), before)
        lock.rmdir(); b.use(A['accountId'])
        self.assertEqual((self.cdir() / '.credentials.json').read_text(), saved)
        self.assertEqual(b.view(b._get(again['attemptId']))['activation'], 'set')

    def test_a_first_add_with_a_stale_lock_is_set(self):
        lock = self.lock_path(); lock.parent.mkdir(parents=True, exist_ok=True); lock.mkdir(); self.age(lock, BS.CLAUDE_LOCK_STALE_S + 600)
        b = self.box(); self.as_account('uuid-A', 'a@example.invalid'); A = self.approve(b)
        self.assertEqual((A['status'], A['activation']), ('verified', 'set')); self.assertTrue(self.ids(b)[A['accountId']]['active'])

    def test_an_unfinished_first_add_finished_by_the_next_pool_action_no_longer_warns(self):
        # Recovery (not Use) finishes the placement when another account is added; the attempt must say set,
        # or the page would keep a red "didn't finish" line (and a Use button) on the account that IS now set.
        b = self.box(); real_put = b._put
        def failing(src, dst):
            if dst.name == '.credentials.json': raise OSError('injected: disk full')
            return real_put(src, dst)
        b._put = failing
        self.as_account('uuid-A', 'a@example.invalid'); A = self.approve(b)
        self.assertEqual(A['activation'], 'unfinished')
        b._put = real_put
        self.as_account('uuid-B', 'b@example.invalid'); B = self.approve(b)        # the next pool action: its keep_active recovers A
        self.assertTrue(self.ids(b)[A['accountId']]['active']); self.assertEqual(B['activation'], 'not_requested')
        self.assertEqual(b.view(b._get(A['attemptId']))['activation'], 'set', 'the recovered placement clears the warning')

    def test_with_an_earlier_change_half_done_another_add_is_a_plain_add(self):
        b = self.box(); self.cdir().mkdir(parents=True, exist_ok=True)
        ghost = 'claude-' + 'ab' * 6                                     # an unfinished change whose saved profile is gone: can't finish now
        b._put(json.dumps({'target': ghost}).encode(), b._claude_journal())
        self.assertEqual(b._claude_journal_target(), ghost)
        self.as_account('uuid-A', 'a@example.invalid'); A = self.approve(b)
        self.assertEqual((A['status'], A['activation']), ('verified', 'not_requested'))
        self.assertFalse(self.ids(b)[A['accountId']]['active'])

    def test_a_first_add_whose_second_file_fails_is_unfinished_not_success(self):
        b = self.box(); real_put = b._put
        def failing(src, dst):
            if dst.name == '.credentials.json': raise OSError('injected: disk full')
            return real_put(src, dst)
        b._put = failing
        self.as_account('uuid-A', 'a@example.invalid'); A = self.approve(b)
        self.assertEqual((A['status'], A['activation']), ('verified', 'unfinished'))
        b._put = real_put; b.use(A['accountId'])       # the next pool action finishes it
        self.assertTrue(self.ids(b)[A['accountId']]['active'])

    def test_CONTROL_the_lock_is_the_config_path_as_written_and_a_legacy_config_is_the_one_used(self):
        # 2.1.316's config save locks "<config path>.lock" (no realpath), and reads a legacy .config.json when it isn't empty.
        b = self.box(); self.as_account('uuid-A', 'a@example.invalid'); A = self.approve(b)
        self.as_account('uuid-B', 'b@example.invalid'); B = self.approve(b)
        # A config dir reached through a link: the CLI names its lock on the path as given, so that is the lock taken here.
        via = self.cdir().parent / 'claude-via-link'; via.symlink_to(self.cdir())
        got = b._claude_config_lock(via / '.claude.json')
        self.assertEqual(got, via / '.claude.json.lock'); got.rmdir(); via.unlink()
        # And a config file that is itself a link is never written through.
        real = self.cdir() / 'real-config.json'; os.replace(self.cdir() / '.claude.json', real); (self.cdir() / '.claude.json').symlink_to(real)
        with self.assertRaises(FAC.Refused): b.use(B['accountId'])
        (self.cdir() / '.claude.json').unlink(); os.replace(real, self.cdir() / '.claude.json')
        legacy = self.cdir() / '.config.json'
        legacy.write_text(json.dumps({'oauthAccount': {'accountUuid': 'uuid-A', 'organizationUuid': 'org-invented', 'emailAddress': 'a@example.invalid'}, 'theme': 'legacy'}))
        b.use(B['accountId'])
        self.assertEqual(json.loads(legacy.read_text())['oauthAccount']['emailAddress'], 'b@example.invalid', 'the account went into the file the CLI reads')
        self.assertEqual(json.loads(legacy.read_text())['theme'], 'legacy')
        self.assertTrue(self.ids(b)[B['accountId']]['active'])


    def test_CONTROL_a_change_that_fails_between_its_two_files_never_corrupts_another_saved_account(self):
        # The config was written as B, then .credentials.json failed (still A); the next Use saved A's tokens as B.
        b = self.box(); self.as_account('uuid-A', 'a@example.invalid'); A = self.approve(b)
        self.as_account('uuid-B', 'b@example.invalid'); B = self.approve(b)
        saved_b = json.loads((b._cpool() / f"{B['accountId']}.json").read_text())['credentials']
        real_put = b._put
        def failing(src, dst):
            if dst.name == '.credentials.json': raise OSError('injected: disk full')
            return real_put(src, dst)
        b._put = failing
        with self.assertRaises(FAC.Refused) as e: b.use(B['accountId'])
        self.assertEqual((e.exception.code, e.exception.kind), (409, 'change_unfinished')); self.assertIn("didn't finish", str(e.exception))
        self.assertTrue(b._claude_journal().exists())
        self.assertEqual((b.current()['claude']['signedIn'], b.current()['claude']['account']), (None, None), 'mid-change is unknown, never B')
        self.assertEqual([a['active'] for a in b.accounts('claude')], [False, False], 'an unfinished change shows no account as set')
        b._put = real_put
        b.use(A['accountId'])                                   # finishes B from its saved profile, then switches to A
        self.assertEqual(json.loads((b._cpool() / f"{B['accountId']}.json").read_text())['credentials'], saved_b, "B's saved sign-in is intact")
        self.assertFalse(b._claude_journal().exists()); self.assertEqual(self.agents(), 'a@example.invalid')
        b.use(B['accountId']); self.assertEqual((self.cdir() / '.credentials.json').read_text(), saved_b, 'and B still signs in as B')


    def test_CONTROL_a_journal_that_cant_be_written_changes_nothing_and_leaves_no_lock(self):
        b = self.box(); self.as_account('uuid-A', 'a@example.invalid'); A = self.approve(b)
        self.as_account('uuid-B', 'b@example.invalid'); B = self.approve(b)
        before = ((self.cdir() / '.claude.json').read_bytes(), (self.cdir() / '.credentials.json').read_bytes())
        real_put = b._put
        def failing(src, dst):
            if dst.name == 'claude-placing.json': raise OSError('injected')
            return real_put(src, dst)
        b._put = failing
        with self.assertRaises(FAC.Refused): b.use(B['accountId'])
        b._put = real_put
        self.assertFalse((self.cdir() / '.claude.json.lock').exists(), "the CLI's config lock taken here is always released")
        self.assertEqual(((self.cdir() / '.claude.json').read_bytes(), (self.cdir() / '.credentials.json').read_bytes()), before)
        b.use(B['accountId']); self.assertEqual(self.agents(), 'b@example.invalid')

    def test_the_legacy_config_is_chosen_exactly_as_the_cli_chooses_it(self):
        d = self.cdir(); d.mkdir(parents=True, exist_ok=True); legacy = d / '.config.json'
        legacy.write_text(''); legacy.chmod(0o400)
        self.assertEqual(BS.Box._claude_config(d).name, '.claude.json', 'an empty read-only legacy file is not the config')
        legacy.chmod(0o600)
        self.assertEqual(BS.Box._claude_config(d).name, '.config.json', 'an empty writable one is, while there is no .claude.json')
        (d / '.claude.json').write_text('{}'); self.assertEqual(BS.Box._claude_config(d).name, '.claude.json')
        legacy.write_text('{"x": 1}'); self.assertEqual(BS.Box._claude_config(d).name, '.config.json', 'a non-empty legacy file wins')




class LoginExitStatus(unittest.TestCase):
    """tmux can report a login's pane dead with no status and no signal: that must never read as a rejected code."""
    def box(self, tmux_out):
        b = object.__new__(BS.Box)
        b.home = Path(tempfile.mkdtemp())
        b._exists = lambda pane: True
        b._tmux = lambda *a, **k: subprocess.CompletedProcess(a, 0, stdout=tmux_out, stderr='')
        return b

    def test_the_recorded_exit_status_wins_over_tmux(self):
        b = self.box('1  ')   # dead, no status, no signal
        a = {'attemptId': 'att1', 'provider': 'claude'}
        d = b._scratch('att1', 'claude'); d.mkdir(parents=True); (d / '.login-exit').write_text('0')
        self.assertEqual(b._exit('p', a), 0)
        (d / '.login-exit').write_text('1')
        self.assertEqual(b._exit('p', a), 1)

    def test_dead_with_neither_status_nor_record_is_unknown_not_rejected(self):
        self.assertEqual(self.box('1  ')._exit('p', {'attemptId': 'att2', 'provider': 'codex'}), 'gone')
        self.assertEqual(self.box('1 0 ')._exit('p', {'attemptId': 'att3', 'provider': 'codex'}), 0)
        self.assertEqual(self.box('1  9')._exit('p', {'attemptId': 'att4', 'provider': 'codex'}), -1)
        self.assertIsNone(self.box('0  ')._exit('p', {'attemptId': 'att5', 'provider': 'codex'}))



class LoginWrapper(unittest.TestCase):
    """The shell a login runs under records its exit status, and exits with it even when the record can't be written."""
    def run_wrapped(self, record, code):
        return subprocess.run(['/bin/sh', '-c', BS.LOGIN_WRAP, str(record), '/bin/sh', '-c', f'exit {code}'], capture_output=True).returncode

    def test_records_and_exits_with_the_login_status(self):
        d = Path(tempfile.mkdtemp())
        for code in (0, 1, 3):
            self.assertEqual(self.run_wrapped(d / '.login-exit', code), code)
            self.assertEqual((d / '.login-exit').read_text(), str(code))

    def test_with_no_record_possible_tmux_still_gets_the_login_status(self):
        d = Path(tempfile.mkdtemp()) / 'missing-folder'   # the record can't be written (like a full disk)
        for code in (0, 1):
            self.assertEqual(self.run_wrapped(d / '.login-exit', code), code)
        self.assertFalse(d.exists())


class StuckVerifying(Case):
    """A sign-in still verifying long after its code (its login was lost, e.g. to a restart) offers Start again, and only then."""
    def test_a_stale_verifying_sign_in_says_so_and_can_be_started_again(self):
        b = self.box(); v = b.start('claude'); aid = v['attemptId']; pane = b._get(aid)['pane']
        b._update(aid, status='verifying', verifyingAt=BS._iso())
        self.assertNotIn('stale', b.view(b._get(aid)), 'just taken: not stale')
        with self.assertRaises(BS.FAC.Refused) as e: b.start('claude', replaces=aid)
        self.assertEqual(e.exception.code, 409, 'a fresh verifying sign-in keeps its result')
        b._update(aid, verifyingAt=BS._iso(time.time() - BS.VERIFY_STALE_S - 5)); b._end(pane)   # its login lost to a restart
        w = b.view(b._get(aid))
        self.assertTrue(w['stale']); self.assertTrue(w['interrupted'])
        n = b.start('claude', replaces=aid)
        self.assertEqual(n['status'], 'waiting'); self.assertNotEqual(n['attemptId'], aid)
        self.assertIn(b._get(aid)['status'], ('superseded', 'verifying', 'failed'))
        self.assertNotEqual(b._get(aid)['status'], 'verified')

class EnvToken(Case):
    """Agents that run on a token set where OpenRig runs (Core passes CLAUDE_CODE_OAUTH_TOKEN to the seats) are signed in that way, on Core's
    word only (SIGNIN_AGENT_ENV_TOKENS, names only); nothing else changes."""
    def test_core_named_token_reads_signed_in_via_token(self):
        cur = self.box(SIGNIN_AGENT_ENV_TOKENS='CLAUDE_CODE_OAUTH_TOKEN').current()
        self.assertEqual(cur['claude'], {'signedIn': True, 'via': 'token', 'account': None, 'since': None})
        self.assertNotEqual(cur['codex'].get('via'), 'token', 'only the provider the name belongs to')
        self.assertEqual(self.box(SIGNIN_AGENT_ENV_TOKENS='ANTHROPIC_API_KEY').current()['claude'].get('via'), 'token')
        self.assertEqual(self.box(SIGNIN_AGENT_ENV_TOKENS='OPENROUTER_API_KEY,ANTHROPIC_AUTH_TOKEN').current()['claude'].get('via'), 'token')
        self.assertNotEqual(self.box(SIGNIN_AGENT_ENV_TOKENS='OPENROUTER_API_KEY,AWS_BEARER_TOKEN_BEDROCK').current()['claude'].get('via'), 'token',
                            'another backend is not a Claude account')
        self.assertNotEqual(self.box(SIGNIN_AGENT_ENV_TOKENS='OPENAI_API_KEY').current()['codex'].get('via'), 'token', 'Codex: not claimed yet')

    def test_the_studios_own_token_never_answers_for_the_agents_once_core_speaks(self):
        toks = {'CLAUDE_CODE_OAUTH_TOKEN': 'sk-ant-oat-fixture', 'ANTHROPIC_API_KEY': 'sk-fixture'}
        b = self.box(SIGNIN_AGENT_ENV_TOKENS='', **toks)   # Core says: no token reaches the seats
        for n in toks: self.assertNotIn(n, b.cli_env, n)
        self.assertNotEqual(b.current()['claude'].get('via'), 'token', "'' = none")
        old = self.box(**toks)   # unset: an older Core, exactly as today
        for n in toks: self.assertIn(n, old.cli_env, n)

    def test_no_names_or_bad_names_change_nothing(self):
        for raw in ('', 'SOMETHING_ELSE', 'CLAUDE_CODE_OAUTH_TOKEN=sk-xyz', 'claude_code_oauth_token', ' CLAUDE_CODE_OAUTH_TOKEN'):
            cur = self.box(SIGNIN_AGENT_ENV_TOKENS=raw).current()
            self.assertNotEqual(cur['claude'].get('via'), 'token', repr(raw))
        self.assertNotIn('via', self.box().current()['claude'], 'unset: the CLI status, as before')



# Sign out ends the provider's session before removing its copies. The fake CLI records what it revoked;
# the loopback TokenServer answers with an invalidated refresh token after that.
class RevokeCodex(Case):
    as_account, approve, ids = Pool.as_account, Pool.approve, Pool.ids
    def revoked(self): return (self.fx / 'codex-revoked.txt').read_text().split() if (self.fx / 'codex-revoked.txt').exists() else []
    def rt(self, b): return json.loads((Path(self.homes['codex_home']) / 'auth.json').read_text())['tokens']['refresh_token']
    def scratch_left(self, b): return sorted(p.name for p in (b.home / 'revoke').iterdir()) if (b.home / 'revoke').exists() else []

    def test_ended_the_login_is_revoked_by_the_clis_own_logout_proven_dead_then_every_copy_goes(self):
        b = self.box(); self.as_account('acct-A', 'a@example.invalid'); A = self.approve(b); rt = self.rt(b)
        so = b.signout(A['accountId'])['signedOut']
        self.assertEqual((so['revoke'], so['complete'], so['removedActive'], so['copies']), ('ended', True, True, 1))
        self.assertIn(rt, self.revoked(), "revoked by the CLI's own logout"); self.assertGreaterEqual(so['probes'], 1)
        self.assertTrue(all(r.get('refresh_token') == rt for r in self.tokens.seen), 'only this login was ever checked')
        self.assertEqual(b._meta()['_signedOut'][A['accountId']]['revoke'], 'ended'); self.assertEqual(self.scratch_left(b), [], 'no private copy left')

    def test_not_confirmed_offline_nothing_is_removed_or_ended_and_it_never_says_signed_out(self):
        b = self.box(); self.as_account('acct-A', 'a@example.invalid'); A = self.approve(b)
        v = self.approve(b, mode='reauth', account=A['accountId'], check=False)   # an open sign-in for A
        before = sorted(p.name for p in b._pool().iterdir()); auth = (Path(self.homes['codex_home']) / 'auth.json').read_bytes()
        (self.fx / 'token-server-mode').write_text('down')
        so = b.signout(A['accountId'])['signedOut']
        self.assertEqual((so['revoke'], so['complete'], so['removedActive'], so['stillActive'], so['copies']), ('notConfirmed', False, False, True, 0))
        self.assertEqual((sorted(p.name for p in b._pool().iterdir()), (Path(self.homes['codex_home']) / 'auth.json').read_bytes()), (before, auth), 'nothing removed')
        # Recorded as not confirmed (0.2.191): the page says so on the account's row after any reload. Never "signed out".
        rec = b._meta()['_signedOut'][A['accountId']]
        self.assertEqual((rec['complete'], rec['revoke']), (False, 'notConfirmed'))
        self.assertEqual({r['accountId']: r for r in b.accounts('codex')}[A['accountId']].get('signOutNotConfirmed'), rec['at'])
        self.assertEqual(b._get(v['attemptId'])['status'], 'waiting', 'nothing ended either'); self.assertEqual(self.scratch_left(b), [])

    def test_after_a_sign_out_not_confirmed_the_agents_renewed_login_is_still_saved_to_its_profile(self):
        b = self.box(); self.as_account('acct-A', 'a@example.invalid'); A = self.approve(b)
        (self.fx / 'token-server-mode').write_text('down')
        self.assertEqual(b.signout(A['accountId'])['signedOut']['revoke'], 'notConfirmed')
        auth = Path(self.homes['codex_home']) / 'auth.json'; j = json.loads(auth.read_text())
        j['tokens']['refresh_token'] = 'invented-rt-renewed'; auth.write_text(json.dumps(j))   # the agent renews, same account
        self.assertEqual(b._keep_active(), A['accountId'])
        self.assertEqual(json.loads((b._pool() / f"{A['accountId']}.json").read_text())['tokens']['refresh_token'], 'invented-rt-renewed')

    def test_a_logout_that_silently_fails_is_bounded_and_not_confirmed(self):
        b = self.box(FIXTURE_LOGOUT='noop'); self.as_account('acct-A', 'a@example.invalid'); A = self.approve(b)
        so = b.signout(A['accountId'])['signedOut']
        self.assertEqual((so['revoke'], so['complete'], so['probes']), ('notConfirmed', False, BS.REVOKE_ROUNDS + 1), 'stops after the bound')
        self.assertTrue((Path(self.homes['codex_home']) / 'auth.json').exists(), 'nothing removed')

    def test_every_minted_login_is_ended_the_last_rounds_too(self):
        # A logout that silently does nothing leaves the login live, so every probe mints a new one; each is ended in turn,
        # the one minted by the LAST round included, before the answer says not confirmed.
        b = self.box(FIXTURE_LOGOUT='noop'); self.as_account('acct-A', 'a@example.invalid'); A = self.approve(b)
        calls, real = [], b._codex_logout
        b._codex_logout = lambda raw, floor=0: (calls.append((json.loads(raw)['tokens']['refresh_token'], floor)), real(raw, floor))[1]
        so = b.signout(A['accountId'])['signedOut']
        self.assertEqual((so['revoke'], so['probes']), ('notConfirmed', BS.REVOKE_ROUNDS + 1))
        self.assertEqual(len(calls), so['probes'] + 1, 'the first logout, then one for every login a probe minted')
        self.assertTrue(all(f == BS.MINTED_LOGOUT_FLOOR_S for _rt, f in calls[1:]), 'a minted login is ended even past the budget')
        self.assertTrue(all(rt.startswith('rt-rot-') for rt, _f in calls[1:]))
        self.assertEqual(self.scratch_left(b), [])

    def test_a_private_copy_left_by_a_killed_controller_is_swept_under_the_lock_and_counted(self):
        # SIGNIN_HOME/revoke/<x> holds a whole login only while one action runs; one still there was left by a crash.
        b = self.box(); self.as_account('acct-A', 'a@example.invalid'); A = self.approve(b)
        left = b.home / 'revoke' / 'deadbeefdeadbeef'; left.mkdir(parents=True, mode=0o700)
        (left / 'auth.json').write_bytes((Path(self.homes['codex_home']) / 'auth.json').read_bytes())
        so = b.signout(A['accountId'])['signedOut']
        self.assertEqual((so['revoke'], so['complete']), ('ended', True))
        self.assertEqual(self.scratch_left(b), [], 'no copy outlives a crash')
        self.assertEqual(b._meta()['_signedOut'][A['accountId']]['revokeLeftovers'], 1, 'and the record counts it')

    def test_remove_anyway_takes_every_copy_without_a_revoke_and_records_it_as_unconfirmed(self):
        b = self.box(); self.as_account('acct-A', 'a@example.invalid'); A = self.approve(b)
        (self.fx / 'token-server-mode').write_text('down')
        self.assertEqual(b.signout(A['accountId'])['signedOut']['revoke'], 'notConfirmed')
        n, r = len(self.tokens.seen), list(self.revoked())   # (the not-confirmed attempt above did try its revoke)
        so = b.signout(A['accountId'], anyway=True)['signedOut']
        self.assertEqual((so['revoke'], so['removedActive'], so['copies']), ('removedUnconfirmed', True, 1))
        self.assertEqual((len(self.tokens.seen), self.revoked()), (n, r), 'no new revoke and no probe')
        self.assertEqual(b._meta()['_signedOut'][A['accountId']]['revoke'], 'removedUnconfirmed')

    def test_a_copy_that_refreshed_on_its_own_is_proven_too_and_the_live_token_a_probe_mints_is_revoked_at_once(self):
        b = self.box(); self.as_account('acct-A', 'a@example.invalid'); A = self.approve(b)
        pool = b._pool(); a_bytes = (pool / f"{A['accountId']}.json").read_bytes()
        (pool / 'work.json').write_bytes(a_bytes.replace(b'new-login', b'refreshed'))   # rig auth save of a refreshed A: its own refresh token
        so = b.signout(A['accountId'])['signedOut']
        self.assertEqual((so['revoke'], so['complete']), ('ended', True))
        minted = [r for r in self.revoked() if r.startswith('rt-rot-')]
        self.assertEqual(len(minted), 1, "the live copy's probe minted one token, and it was revoked in turn")
        for f in [b.home / 'accounts.json', b.handoff]: self.assertNotIn(minted[0].encode(), f.read_bytes(), 'a minted token is never written')
        self.assertEqual(self.scratch_left(b), [])

    def test_a_login_naming_another_issuer_never_sends_its_token_anywhere(self):
        b = self.box(); self.as_account('acct-A', 'a@example.invalid'); A = self.approve(b)
        f = Path(self.homes['codex_home']) / 'auth.json'; d = json.loads(f.read_text())
        d['tokens']['oauth_provenance'] = {'issuer': 'https://evil.example.invalid', 'client_id': 'x'}; f.write_text(json.dumps(d))
        (b._pool() / f"{A['accountId']}.json").write_text(json.dumps(d))
        (self.fx / 'codex-revoked.txt').unlink(missing_ok=True); self.tokens.seen.clear()
        so = b.signout(A['accountId'])['signedOut']
        self.assertEqual(so['revoke'], 'notConfirmed'); self.assertEqual(self.tokens.seen, [], 'no refresh request at all')

    def test_cores_switch_temp_beside_the_sign_in_is_a_copy_too(self):
        b = self.box(); self.as_account('acct-A', 'a@example.invalid'); A = self.approve(b)
        codex = Path(self.homes['codex_home']); (codex / 'auth.json.tmp-4242').write_bytes((codex / 'auth.json').read_bytes())   # a crashed rig auth switch
        so = b.signout(A['accountId'])['signedOut']
        self.assertEqual((so['revoke'], so['complete']), ('ended', True)); self.assertFalse((codex / 'auth.json.tmp-4242').exists())

    def test_a_login_with_nothing_online_to_end_is_removed_and_says_so(self):
        b = self.box(FIXTURE_CODEX_REFRESH='0'); self.as_account('acct-A', 'a@example.invalid'); A = self.approve(b)
        so = b.signout(A['accountId'])['signedOut']
        self.assertEqual((so['revoke'], so['complete'], so['probes']), ('none', True, 0))

    def test_only_loopback_can_stand_in_for_the_token_endpoint(self):
        self.assertEqual(BS.codex_token_url({}), BS.CODEX_TOKEN_URL)
        for v in ('https://evil.example.invalid/oauth/token', 'http://10.0.0.1:80/oauth/token', 'http://127.0.0.1:9/elsewhere', 'http://localhost:9/oauth/token'):
            self.assertEqual(BS.codex_token_url({'SIGNIN_CODEX_TOKEN_URL': v}), BS.CODEX_TOKEN_URL, v)
        self.assertEqual(BS.codex_token_url({'SIGNIN_CODEX_TOKEN_URL': 'http://127.0.0.1:4321/oauth/token'}), BS.CODEX_TOKEN_URL, "not without the test flag")
        self.assertEqual(BS.codex_token_url({'SIGNIN_CODEX_TOKEN_URL': 'http://127.0.0.1:4321/oauth/token', 'SIGNIN_TEST_HOOKS': '1'}), 'http://127.0.0.1:4321/oauth/token')

    def test_a_read_during_codexs_in_place_write_is_read_again(self):
        b = self.box(); p = self.tmp / 'mid.json'; p.write_bytes(b'{"tokens": ')   # truncated, mid-write
        def finish(): time.sleep(0.02); p.write_bytes(b'{"tokens": {"account_id": "x"}}')
        threading.Thread(target=finish).start()
        self.assertEqual(json.loads(b._read_login(p))['tokens']['account_id'], 'x')


class RevokeClaude(Case):
    as_account, approve, cdir, ids = ClaudePool.as_account, ClaudePool.approve, ClaudePool.cdir, ClaudePool.ids
    def revoked(self): return (self.fx / 'claude-revoked.txt').read_text().split() if (self.fx / 'claude-revoked.txt').exists() else []
    def probes(self): return [json.loads(x) for x in (self.fx / 'claude-probes.log').read_text().splitlines()] if (self.fx / 'claude-probes.log').exists() else []

    def test_ended_by_the_clis_logout_proven_with_the_cli_itself_harmlessly(self):
        b = self.box(); self.as_account('uuid-A', 'a@example.invalid'); A = self.approve(b)
        rt = json.loads((self.cdir() / '.credentials.json').read_text())['claudeAiOauth']['refreshToken']
        so = b.signout(A['accountId'])['signedOut']
        self.assertEqual((so['revoke'], so['complete'], so['removedActive']), ('ended', True, True)); self.assertIn(rt, self.revoked())
        pr = self.probes(); self.assertGreaterEqual(len(pr), 1)
        self.assertEqual(pr[0]['argv'], ['--tools', '', '--no-session-persistence', '--disable-slash-commands', '--strict-mcp-config'], 'no tools, no session')
        self.assertIn(str(b.home / 'revoke'), pr[0]['cwd'], 'from a private copy, never a seat folder')
        self.assertEqual(sorted((b.home / 'revoke').iterdir()), [], 'and the private copy is gone')

    def test_not_confirmed_when_the_probe_answers_anything_but_the_clis_own_words(self):
        b = self.box(FIXTURE_CLAUDE_PROBE='unknown'); self.as_account('uuid-A', 'a@example.invalid'); A = self.approve(b)
        so = b.signout(A['accountId'])['signedOut']
        self.assertEqual((so['revoke'], so['complete'], so['removedActive']), ('notConfirmed', False, False))
        self.assertTrue((self.cdir() / '.credentials.json').exists(), 'nothing removed; the agents are still signed in')
        so = b.signout(A['accountId'], anyway=True)['signedOut']
        self.assertEqual((so['revoke'], so['removedActive']), ('removedUnconfirmed', True))

    # A running Claude renews its login while the sign-out is proving the old one ended. The renewed
    # .credentials.json is the same account with tokens the proof never saw, so the sign-out stopped short ("couldn't confirm"), or
    # finished but left the agents' sign-in in place, and the account came back on the page with "who added it isn't known".
    # The renewed login is the same session as the one signed out, so it dies with it (the fixture CLI: "<refresh token>.renewed"). It is
    # only ever ASKED whether it works, never ended from here: a login that isn't dead (a new one, made by the person) is kept.
    def renew(self):
        f = self.cdir() / '.credentials.json'; j = json.loads(f.read_text())
        j['claudeAiOauth'].update(accessToken='invented-renewed-' + secrets.token_hex(3), refreshToken=j['claudeAiOauth']['refreshToken'] + '.renewed')
        f.write_text(json.dumps(j)); return j['claudeAiOauth']['refreshToken']

    def test_a_login_renewed_while_the_sign_out_proves_the_old_one_is_proven_dead_with_it_and_removed_too(self):
        b = self.box(); self.as_account('uuid-A', 'a@example.invalid'); A = self.approve(b)
        real, got = b._end_at_provider, {}
        def end_then_renew(*a, **k):
            r = real(*a, **k)
            if 'rt' not in got: got['rt'] = self.renew()   # once: the CLI refreshes right after the first proof
            return r
        b._end_at_provider = end_then_renew
        so = b.signout(A['accountId'])['signedOut']
        self.assertEqual((so['revoke'], so['complete'], so['removedActive'], so['stillActive']), ('ended', True, True, False))
        self.assertNotIn(got['rt'], self.revoked(), 'proven dead with the session it renewed, never ended from here')
        self.assertFalse((self.cdir() / '.credentials.json').exists())
        self.assertEqual(set(self.ids(b)), set(), 'and the account is not on the page any more')

    def test_a_login_renewed_right_before_the_remove_is_proven_dead_with_it_and_removed_too(self):
        b = self.box(); self.as_account('uuid-A', 'a@example.invalid'); A = self.approve(b)
        cred, real, got = self.cdir() / '.credentials.json', b._remove_active_if, {}
        def renew_then_remove(path, same, hold=None):
            if path == cred and 'rt' not in got: got['rt'] = self.renew()
            return real(path, same, hold)
        b._remove_active_if = renew_then_remove
        so = b.signout(A['accountId'])['signedOut']
        self.assertEqual((so['revoke'], so['complete'], so['removedActive'], so['stillActive']), ('ended', True, True, False))
        self.assertNotIn(got['rt'], self.revoked()); self.assertFalse(cred.exists())
        self.assertEqual(set(self.ids(b)), set(), 'never back on the page as "who added it isn\'t known"')

    def test_CONTROL_a_renewed_login_that_cant_be_proven_ended_is_never_removed_and_the_sign_out_says_so(self):
        b = self.box(); self.as_account('uuid-A', 'a@example.invalid'); A = self.approve(b)
        cred, real, got = self.cdir() / '.credentials.json', b._remove_active_if, {}
        def renew_then_remove(path, same, hold=None):
            if path == cred and 'rt' not in got: got['rt'] = self.renew(); b.cli_env['FIXTURE_CLAUDE_PROBE'] = 'unknown'   # and Anthropic stops answering
            return real(path, same, hold)
        b._remove_active_if = renew_then_remove
        so = b.signout(A['accountId'])['signedOut']
        self.assertEqual((so['complete'], so['removedActive'], so['stillActive']), (False, False, True))
        self.assertIn(got['rt'], cred.read_text(), 'a login not proven ended is left as it is')
        rec = b._meta()['_signedOut'][A['accountId']]
        self.assertEqual((rec['complete'], rec['revoke']), (False, 'notConfirmed'), 'the renewed login was not confirmed ended')

    def test_CONTROL_a_new_live_login_for_the_same_person_arriving_right_before_the_remove_is_never_ended_or_removed(self):
        b = self.box(); self.as_account('uuid-A', 'a@example.invalid'); A = self.approve(b)
        cred, real, got = self.cdir() / '.credentials.json', b._remove_active_if, {}
        def login_then_remove(path, same, hold=None):
            if path == cred and 'rt' not in got:   # the person signs in again (/login): a new session, live
                j = json.loads(cred.read_text()); j['claudeAiOauth'].update(accessToken='invented-new', refreshToken='invented-rt-new-login'); cred.write_text(json.dumps(j)); got['rt'] = 'invented-rt-new-login'
            return real(path, same, hold)
        b._remove_active_if = login_then_remove
        so = b.signout(A['accountId'])['signedOut']
        self.assertEqual((so['revoke'], so['complete'], so['removedActive'], so['stillActive']), ('notConfirmed', False, False, True))
        self.assertIn('invented-rt-new-login', cred.read_text()); self.assertNotIn('invented-rt-new-login', self.revoked(), 'never ended')
        self.assertEqual(b._meta()['_signedOut'][A['accountId']]['revoke'], 'notConfirmed')

    def test_a_sign_out_anthropic_didnt_confirm_is_recorded_and_its_row_says_so_until_one_is(self):
        b = self.box(FIXTURE_CLAUDE_PROBE='unknown'); self.as_account('uuid-A', 'a@example.invalid'); A = self.approve(b)
        so = b.signout(A['accountId'])['signedOut']
        self.assertEqual((so['revoke'], so['complete']), ('notConfirmed', False))
        rec = b._meta()['_signedOut'][A['accountId']]
        self.assertEqual((rec['provider'], rec['complete'], rec['revoke']), ('claude', False, 'notConfirmed'))
        row = {r['accountId']: r for r in b.accounts('claude')}[A['accountId']]
        self.assertEqual((row['label'], row['active'], row['addedBy'] is not None or 'addedBy' in row), ('a@example.invalid', True, True), 'the record is kept')
        self.assertEqual(row.get('signOutNotConfirmed'), rec['at'], 'the row says the last sign-out was not confirmed, after any reload')
        self.assertNotIn('cameBack', row, 'it never came back: it never left')
        b.cli_env.pop('FIXTURE_CLAUDE_PROBE')
        so = b.signout(A['accountId'])['signedOut']
        self.assertEqual((so['revoke'], so['complete']), ('ended', True))
        self.assertEqual(b._meta()['_signedOut'][A['accountId']]['revoke'], 'ended'); self.assertEqual(set(self.ids(b)), set())

    def test_after_a_sign_out_not_confirmed_the_agents_renewed_login_is_still_saved_to_its_profile(self):
        # The account never left (its copies are kept), so the agents' newest tokens still reach its saved profile; otherwise a
        # later Use would put back tokens Anthropic may have rotated away. A sign-out that WAS confirmed still never re-saves a comeback.
        b = self.box(FIXTURE_CLAUDE_PROBE='unknown'); self.as_account('uuid-A', 'a@example.invalid'); A = self.approve(b)
        self.assertEqual(b.signout(A['accountId'])['signedOut']['revoke'], 'notConfirmed')
        rt = self.renew()
        self.assertEqual(b._claude_keep_active(), A['accountId'])
        saved = json.loads((b._cpool() / f"{A['accountId']}.json").read_text())
        self.assertIn(rt, saved['credentials'], 'the renewed login is saved to its profile')

    def test_a_logout_that_silently_fails_is_bounded(self):
        b = self.box(FIXTURE_LOGOUT='noop'); self.as_account('uuid-A', 'a@example.invalid'); A = self.approve(b)
        so = b.signout(A['accountId'])['signedOut']
        self.assertEqual((so['revoke'], so['probes']), ('notConfirmed', BS.REVOKE_ROUNDS + 1))

    def test_remove_anyway_waives_the_proof_never_identity_a_switch_right_before_the_remove_is_kept(self):
        # With anyway, a switch to another person between the re-read and the remove must not delete THAT person's sign-in.
        b = self.box(); self.as_account('uuid-A', 'a@example.invalid'); A = self.approve(b)
        cred = self.cdir() / '.credentials.json'
        other = json.dumps({'claudeAiOauth': {'accessToken': 'invented-at-B', 'refreshToken': 'invented-rt-B'}})
        real = b._remove_active_if
        def switch_then_remove(path, same, hold=None):
            if path == cred: cred.write_text(other)   # another person's sign-in lands right before the remove
            return real(path, same, hold)
        b._remove_active_if = switch_then_remove
        so = b.signout(A['accountId'], anyway=True)['signedOut']
        self.assertEqual((so['revoke'], so['removedActive'], so['complete']), ('removedUnconfirmed', False, False))
        self.assertEqual(cred.read_text(), other, "the other person's sign-in is kept")

    def test_remove_anyway_of_the_other_claude_sign_in_keeps_a_switch_right_before_the_remove(self):
        self.cdir().mkdir(parents=True, exist_ok=True); cred = self.cdir() / '.credentials.json'
        cred.write_text('{"claudeAiOauth": {"accessToken": "invented-x", "refreshToken": "invented-rt-other"}}')
        other = json.dumps({'claudeAiOauth': {'accessToken': 'invented-at-B', 'refreshToken': 'invented-rt-B'}})
        b = self.box(); real = b._remove_active_if
        def switch_then_remove(path, same, hold=None):
            if path == cred: cred.write_text(other)
            return real(path, same, hold)
        b._remove_active_if = switch_then_remove
        out = b.signout_other('claude', anyway=True)['signedOut']
        self.assertEqual((out['revoke'], out['removedActive'], out['complete']), ('removedUnconfirmed', False, False))
        self.assertEqual(cred.read_text(), other)

    def test_the_other_claude_sign_in_is_ended_at_anthropic_too(self):
        self.cdir().mkdir(parents=True, exist_ok=True)
        (self.cdir() / '.credentials.json').write_text('{"claudeAiOauth": {"accessToken": "invented-x", "refreshToken": "invented-rt-other"}}')
        b = self.box(); out = b.signout_other('claude')['signedOut']
        self.assertEqual((out['revoke'], out['removedActive']), ('ended', True)); self.assertIn('invented-rt-other', self.revoked())


class ClaudeCode2330Link(Case):
    """Claude Code 2.1.330's login link: https://claude.ai/oauth/authorize?z-<43 base64url>, no state=. The contract
    reads its state from the 43 characters; the code is still authorizationCode#state and binds to THIS attempt."""
    def test_the_opaque_link_gives_its_state_and_nothing_looser_passes(self):
        st = 'A' * 20 + '_-' + 'b' * 21
        self.assertEqual(FAC._url_state(f'https://claude.ai/oauth/authorize?z-{st}'), st)
        for bad in (f'https://claude.ai/oauth/authorize?z-{st}&x=1', f'https://claude.ai/oauth/authorize?z-{st[:-1]}', f'https://claude.ai/oauth/authorize?y-{st}',
                    f'https://evil.example.invalid/oauth/authorize?z-{st}', f'http://claude.ai/oauth/authorize?z-{st}', f'https://claude.ai/oauth/authorize?z-{st}#f',
                    f'https://claude.ai/other?z-{st}', f'https://claude.ai/oauth/authorize?state={st}'):
            self.assertIsNone(FAC._url_state(bad), bad)
        self.assertEqual(FAC._url_state('https://platform.claude.com/oauth/authorize?code=true&state=abc'), 'abc', 'the older links still pass')

    def test_a_studio_sign_in_on_the_new_link_binds_the_pasted_code_to_its_attempt(self):
        b = self.box(FIXTURE_LINK='opaque'); ClaudePool.as_account(self, 'uuid-N', 'n@example.invalid')
        v = b.start('claude'); self.assertEqual(v['status'], 'waiting'); self.assertTrue(v['link'].startswith('https://claude.ai/oauth/authorize?z-'))
        a = b.submit(v['attemptId'], f"AUTHCODE#{FAC._url_state(v['link'])}")['attempt']
        self.assertEqual((a['status'], a['activation']), ('verified', 'set'))
        v2 = b.start('claude')
        with self.assertRaises(FAC.Refused): b.submit(v2['attemptId'], 'AUTHCODE#' + 'x' * 43)   # another attempt's state: refused


class RevokeConcurrentLogin(Case):
    """A CLI/Core write outside our lock must not be mistaken for the login just proven dead."""
    def test_a_new_codex_login_for_the_same_person_during_the_probe_is_kept(self):
        b = self.box(); Pool.as_account(self, 'acct-A', 'a@example.invalid'); a = Pool.approve(self, b)
        path = Path(self.homes['codex_home']) / 'auth.json'
        saved = b._pool() / f"{a['accountId']}.json"; before = saved.read_bytes()
        fresh = json.loads(path.read_bytes()); fresh['tokens']['refresh_token'] = 'invented-fresh-login'
        fresh = json.dumps(fresh).encode(); end = b._end_at_provider
        def change(*args):
            result = end(*args); path.write_bytes(fresh); return result
        b._end_at_provider = change
        so = b.signout(a['accountId'])['signedOut']
        self.assertEqual((so['revoke'], so['complete']), ('notConfirmed', False))
        self.assertEqual(path.read_bytes(), fresh); self.assertEqual(saved.read_bytes(), before)

    def test_a_new_claude_login_for_the_same_person_during_the_probe_is_kept(self):
        b = self.box(); ClaudePool.as_account(self, 'uuid-A', 'a@example.invalid'); a = ClaudePool.approve(self, b)
        path = Path(self.homes['claude_config_dir']) / '.credentials.json'
        saved = b._cpool() / f"{a['accountId']}.json"; before = saved.read_bytes()
        fresh = json.loads(path.read_text()); fresh['claudeAiOauth']['refreshToken'] = 'invented-fresh-login'
        fresh = json.dumps(fresh); end = b._end_at_provider
        def change(*args):
            result = end(*args); path.write_text(fresh); return result
        b._end_at_provider = change
        so = b.signout(a['accountId'])['signedOut']
        self.assertEqual((so['revoke'], so['complete']), ('notConfirmed', False))
        self.assertEqual(path.read_text(), fresh); self.assertEqual(saved.read_bytes(), before)

    def test_a_named_claude_login_arriving_during_an_other_signout_is_kept(self):
        b = self.box(); d = Path(self.homes['claude_config_dir']); d.mkdir(parents=True)
        path = d / '.credentials.json'; path.write_text('{"claudeAiOauth":{"refreshToken":"invented-old"}}')
        fresh = '{"claudeAiOauth":{"refreshToken":"invented-new"}}'; end = b._end_at_provider
        def change(*args):
            result = end(*args); path.write_text(fresh)
            (d / '.claude.json').write_text(json.dumps({'oauthAccount': {'accountUuid': 'uuid-new', 'emailAddress': 'new@example.invalid'}}))
            return result
        b._end_at_provider = change
        so = b.signout_other('claude')['signedOut']
        self.assertFalse(so['removedActive']); self.assertEqual(path.read_text(), fresh)
        self.assertIn('oauthAccount', json.loads((d / '.claude.json').read_text()))

    def test_unconfirmed_signout_closes_every_pool_file_it_opened(self):
        for provider in ('codex', 'claude'):
            with self.subTest(provider=provider):
                b = self.box('box-' + provider, FIXTURE_CLAUDE_PROBE='unknown')
                if provider == 'codex':
                    Pool.as_account(self, 'acct-A', 'a@example.invalid'); a = Pool.approve(self, b)
                    (self.fx / 'token-server-mode').write_text('down')
                else:
                    ClaudePool.as_account(self, 'uuid-A', 'a@example.invalid'); a = ClaudePool.approve(self, b)
                held = []; scan = b._scan_pool
                def capture(*args, **kwargs):
                    result = scan(*args, **kwargs); held.extend(result[1].values()); return result
                b._scan_pool = capture
                so = b.signout(a['accountId'])['signedOut']
                self.assertEqual(so['revoke'], 'notConfirmed'); self.assertTrue(held)
                try: self.assertTrue(all(f.closed for f in held), 'no pool descriptors retained after the early return')
                finally:
                    for f in held: f.close()

    def test_slow_logout_uses_the_whole_operation_budget_and_removes_its_private_copy(self):
        from unittest.mock import patch
        for provider in ('codex', 'claude'):
            with self.subTest(provider=provider):
                b = self.box('budget-' + provider)
                if provider == 'codex':
                    Pool.as_account(self, 'acct-B', 'b@example.invalid'); a = Pool.approve(self, b)
                else:
                    ClaudePool.as_account(self, 'uuid-B', 'b@example.invalid'); a = ClaudePool.approve(self, b)
                slow = self.tmp / ('slow-' + provider)
                slow.write_text('#!/usr/bin/python3\nimport time\ntime.sleep(5)\n'); slow.chmod(0o700)
                b.bins[provider] = str(slow); started = time.monotonic()
                with patch.object(BS, 'END_BUDGET_S', 0.15): so = b.signout(a['accountId'])['signedOut']
                self.assertLess(time.monotonic() - started, 3)
                self.assertEqual((so['revoke'], so['removedActive'], so['complete']), ('notConfirmed', False, False))
                self.assertEqual(list((b.home / 'revoke').iterdir()), [], 'cleanup runs before the enclosing HTTP controller could kill it')

    def test_a_new_pool_login_during_cleanup_is_kept_and_makes_the_result_incomplete(self):
        b = self.box(); Pool.as_account(self, 'acct-A', 'a@example.invalid'); a = Pool.approve(self, b)
        fresh = json.loads((Path(self.homes['codex_home']) / 'auth.json').read_bytes())
        fresh['tokens']['refresh_token'] = 'invented-late-login'; raw = json.dumps(fresh).encode()
        late = b._pool() / 'late.json'; end_attempts = b._end_attempts_for
        def write(*args):
            result = end_attempts(*args); late.write_bytes(raw); return result
        b._end_attempts_for = write
        so = b.signout(a['accountId'])['signedOut']
        self.assertFalse(so['complete']); self.assertEqual(late.read_bytes(), raw)

    def test_an_unreadable_401_or_client_error_is_not_proof_the_login_ended(self):
        import io, urllib.error
        from unittest.mock import patch
        for i,body in enumerate([b'<html>Unauthorized</html>', b'{"error":{"code":"invalid_client"}}']):
            with self.subTest(body=body):
                b = self.box('http-' + str(i), FIXTURE_LOGOUT='noop')
                Pool.as_account(self, 'acct-A', 'a@example.invalid'); a = Pool.approve(self, b)
                path = Path(self.homes['codex_home']) / 'auth.json'; before = path.read_bytes()
                def response(req, **kw): raise urllib.error.HTTPError(req.full_url, 401, 'Unauthorized', {}, io.BytesIO(body))
                with patch('urllib.request.urlopen', side_effect=response): so = b.signout(a['accountId'])['signedOut']
                self.assertEqual((so['revoke'], so['complete'], so['removedActive']), ('notConfirmed', False, False))
                self.assertEqual(path.read_bytes(), before)


class AgentsEnvDefault(Case):
    """SIGNIN_CLAUDE_AGENTS_ENV: how the box's agents run Claude. 'default' = WITHOUT CLAUDE_CONFIG_DIR, so
    their account lives in <HOME>/.claude.json by the CLI's own rule and their credentials in <HOME>/.claude/.credentials.json: Sign in
    places the account there, Sign out clears it there, and their status is read without CLAUDE_CONFIG_DIR. 'config-dir' (unset) is today."""
    def boxd(self, mode='default'):
        return BS.Box(self.tmp / 'box-d', 'box-d', socket=self.sock, claude=str(BIN / 'claude'), codex=str(BIN / 'codex'), env=self.env,
                      claude_agents_env=mode, **self.homes)
    def as_account(self, uuid, email):
        self.fx.mkdir(parents=True, exist_ok=True); (self.fx / 'claude-account.txt').write_text(f'{uuid} {email}')
    def approve(self, b):
        v = b.start('claude'); return b.submit(v['attemptId'], f"AUTHCODE#{FAC._url_state(v['link'])}")['attempt']
    def home_cfg(self): return Path(self.homes['agent_home']) / '.claude.json'
    def dir_cfg(self): return Path(self.homes['claude_config_dir']) / '.claude.json'
    def creds(self): return Path(self.homes['claude_config_dir']) / '.credentials.json'

    def test_default_places_the_account_in_the_home_root_file_and_sign_out_clears_it_there(self):
        self.home_cfg().parent.mkdir(parents=True, exist_ok=True)
        self.home_cfg().write_text(json.dumps({'theme': 'dark', 'projects': {'x': 1}}))
        b = self.boxd(); self.as_account('uuid-A', 'a@example.invalid'); A = self.approve(b)
        self.assertEqual(A['status'], 'verified')
        conf = json.loads(self.home_cfg().read_text())
        self.assertEqual(conf['oauthAccount']['emailAddress'], 'a@example.invalid', "the account is where an env-less lead reads it")
        self.assertEqual((conf['theme'], conf['projects']), ('dark', {'x': 1}), 'every other setting kept')
        self.assertFalse(self.dir_cfg().exists() and 'oauthAccount' in json.loads(self.dir_cfg().read_text()), 'nothing placed in the file the lead never reads')
        self.assertTrue(self.creds().is_file(), 'the credentials are where both modes read them')
        self.assertTrue({a['accountId']: a for a in b.accounts('claude')}[A['accountId']]['active'])
        # The agents' status is read as they run it: no CLAUDE_CONFIG_DIR.
        st = [r for r in self.seen() if r['what'] == 'claude status' and r.get('CLAUDE_CONFIG_DIR') in (None, '')]
        self.assertTrue(st, 'a status check ran without CLAUDE_CONFIG_DIR')
        so = b.signout(A['accountId'])['signedOut']
        self.assertEqual((so['wasActive'], so['removedActive'], so['complete']), (True, True, True), so)
        conf = json.loads(self.home_cfg().read_text())
        self.assertNotIn('oauthAccount', conf, "the home-root account an env-less lead reads is cleared (it used to be left behind)")
        self.assertEqual((conf['theme'], conf['projects']), ('dark', {'x': 1}), 'every other setting kept')
        self.assertFalse(self.creds().exists())

    def test_config_dir_unset_is_unchanged(self):
        b = self.boxd('config-dir'); self.as_account('uuid-A', 'a@example.invalid'); A = self.approve(b)
        self.assertEqual(json.loads(self.dir_cfg().read_text())['oauthAccount']['emailAddress'], 'a@example.invalid')
        self.assertFalse(self.home_cfg().exists(), 'the home-root file is never written in config-dir')
        b.signout(A['accountId'])
        self.assertNotIn('oauthAccount', json.loads(self.dir_cfg().read_text()))

    def test_bindings_take_the_mode_and_refuse_anything_else(self):
        base = {'SIGNIN_HOME': str(self.tmp / 'h'), 'SIGNIN_MACHINE': 'box-a', 'SIGNIN_CLAUDE': str(BIN / 'claude'), 'SIGNIN_CODEX': str(BIN / 'codex'),
                'SIGNIN_AGENT_HOME': self.homes['agent_home'], 'SIGNIN_CODEX_HOME': self.homes['codex_home'], 'SIGNIN_CLAUDE_CONFIG_DIR': self.homes['claude_config_dir']}
        self.assertEqual(BS.bindings(base)['SIGNIN_CLAUDE_AGENTS_ENV'], 'config-dir', 'unset is today')
        self.assertEqual(BS.bindings({**base, 'SIGNIN_CLAUDE_AGENTS_ENV': 'default'})['SIGNIN_CLAUDE_AGENTS_ENV'], 'default')
        for bad in ({**base, 'SIGNIN_CLAUDE_AGENTS_ENV': 'banana'},
                    {**base, 'SIGNIN_CLAUDE_AGENTS_ENV': 'default', 'SIGNIN_CLAUDE_CONFIG_DIR': str(self.tmp / 'elsewhere' / '.claude')}):
            with self.assertRaises(FAC.Refused) as e: BS.bindings(bad)
            self.assertEqual((e.exception.code, getattr(e.exception, 'kind', None)), (503, 'not_set_up'))
            self.assertIn('SIGNIN_CLAUDE_AGENTS_ENV', str(e.exception))
        # A 'default' box whose config dir isn't <HOME>/.claude: either setting may be the wrong one, so the refusal names both.
        with self.assertRaises(FAC.Refused) as e:
            BS.bindings({**base, 'SIGNIN_CLAUDE_AGENTS_ENV': 'default', 'SIGNIN_CLAUDE_CONFIG_DIR': str(self.tmp / 'elsewhere' / '.claude')})
        self.assertIn('SIGNIN_CLAUDE_CONFIG_DIR', str(e.exception))
        with self.assertRaises(FAC.Refused) as e: BS.bindings({**base, 'SIGNIN_CLAUDE_AGENTS_ENV': 'banana'})
        self.assertNotIn('SIGNIN_CLAUDE_CONFIG_DIR', str(e.exception), 'an unknown mode names only the mode')
        with self.assertRaises(ValueError): self.boxd('banana')

    # The CLI's config lock is on the file the agents read: in 'default', <HOME>/.claude.json.lock.
    def short_lock_wait(self):
        was = BS.CLAUDE_LOCK_WAIT_S; BS.CLAUDE_LOCK_WAIT_S = 0.5
        self.addCleanup(setattr, BS, 'CLAUDE_LOCK_WAIT_S', was)

    def test_default_a_held_home_config_lock_places_nothing_and_the_lock_is_kept(self):
        self.short_lock_wait()
        self.home_cfg().parent.mkdir(parents=True, exist_ok=True); self.home_cfg().write_text(json.dumps({'theme': 'dark'}))
        lock = Path(str(self.home_cfg()) + '.lock'); lock.mkdir()   # a running Claude is saving the file the lead reads
        before = self.home_cfg().read_bytes()
        b = self.boxd(); self.as_account('uuid-A', 'a@example.invalid'); A = self.approve(b)
        self.assertEqual((A['status'], A.get('activation')), ('verified', 'failed'), 'the sign-in is kept; placing it waited and gave up')
        self.assertEqual(self.home_cfg().read_bytes(), before, 'nothing written under a held lock')
        self.assertFalse(self.creds().exists(), 'the credentials go in only with the account')
        self.assertFalse(list(self.home_cfg().parent.glob('.claude.json.*.tmp')), 'no temp copy left')
        self.assertTrue(lock.is_dir(), "the CLI's lock is never removed from here")
        lock.rmdir()
        # CONTROL: the config dir's file is NOT the one locked in 'default': a lock there doesn't stop the placement.
        dlock = Path(str(self.dir_cfg()) + '.lock'); dlock.parent.mkdir(parents=True, exist_ok=True); dlock.mkdir()
        b2 = self.boxd(); self.as_account('uuid-B', 'b@example.invalid'); B = self.approve(b2)
        self.assertEqual(json.loads(self.home_cfg().read_text())['oauthAccount']['emailAddress'], 'b@example.invalid')
        dlock.rmdir()

    def test_sign_out_with_the_config_locked_is_not_complete_and_says_the_account_stayed(self):
        b = self.boxd(); self.as_account('uuid-A', 'a@example.invalid'); A = self.approve(b)
        self.assertEqual(json.loads(self.home_cfg().read_text())['oauthAccount']['emailAddress'], 'a@example.invalid')
        self.short_lock_wait()
        lock = Path(str(self.home_cfg()) + '.lock'); lock.mkdir()
        so = b.signout(A['accountId'])['signedOut']
        self.assertEqual((so['removedActive'], so['accountLeft'], so['complete']), (True, True, False), so)
        self.assertFalse(self.creds().exists(), 'the credentials still go')
        self.assertIn('oauthAccount', json.loads(self.home_cfg().read_text()), 'the account name stayed, and the answer says so')
        lock.rmdir()

    def test_sign_out_with_a_symlinked_config_is_never_called_complete_and_changes_nothing_through_the_link(self):
        b = self.boxd(); self.as_account('uuid-A', 'a@example.invalid'); A = self.approve(b)
        real = self.tmp / 'elsewhere.json'; real.write_bytes(self.home_cfg().read_bytes())
        self.home_cfg().unlink(); self.home_cfg().symlink_to(real)   # a box that links ~/.claude.json somewhere else
        so = b.signout(A['accountId'])['signedOut']
        # Read only as a regular file, the config names no one, so who the agents are signed in as can't be told from here: their
        # credentials stay, and the answer says so instead of 'complete'.
        self.assertEqual((so['configUnreadable'], so['complete']), (True, False), so)
        self.assertTrue(self.creds().exists(), 'credentials that may still be the agents\' sign-in are never removed blind')
        self.assertTrue(self.home_cfg().is_symlink(), 'the link is never replaced')
        self.assertIn('oauthAccount', json.loads(real.read_text()), 'its target is never written through the link')

    def test_CONTROL_sign_out_when_the_config_names_no_account_is_complete(self):
        b = self.boxd(); self.as_account('uuid-A', 'a@example.invalid'); A = self.approve(b)
        conf = json.loads(self.home_cfg().read_text()); conf.pop('oauthAccount'); self.home_cfg().write_text(json.dumps(conf))
        so = b.signout(A['accountId'])['signedOut']
        self.assertEqual((so['accountLeft'], so['complete']), (False, True), 'nothing to clear is not a failure')

    def test_housekeeping_sweeps_a_crashed_config_temp_only_when_its_writer_is_gone_and_it_is_old(self):
        dead = next((p for p in range(4_000_000, 4_000_100) if not BS._pid_alive(p)), None)
        if dead is None: self.skipTest('no free process id found')
        folder = self.home_cfg().parent; folder.mkdir(parents=True, exist_ok=True)
        old = time.time() - BS.CLAUDE_TMP_STALE_S - 60
        def tmp(name, age=old, link=False):
            q = folder / name
            if link: q.symlink_to(self.tmp / 'nowhere')
            else: q.write_text('{"oauthAccount": {}}'); os.utime(q, (age, age))
            return q
        gone = tmp(f'.claude.json.{dead}.abc123.tmp')
        gone_dir = Path(self.homes['claude_config_dir']); gone_dir.mkdir(parents=True, exist_ok=True)
        gone2 = gone_dir / f'.claude.json.{dead}.0f0f0f.tmp'; gone2.write_text('{}'); os.utime(gone2, (old, old))
        fresh = tmp(f'.claude.json.{dead}.def456.tmp', age=time.time())
        live = tmp(f'.claude.json.{os.getpid()}.aaa111.tmp')
        other = tmp('.claude.json.backup')
        notours = tmp(f'.claude.json.tmp.{dead}.123')
        link = tmp(f'.claude.json.{dead}.bbb222.tmp', link=True)
        self.boxd().tidy()
        self.assertFalse(gone.exists() or gone2.exists(), "an old copy whose writer is gone is removed, in either config folder")
        for q, why in ((fresh, 'too recent'), (live, 'its writer is running'), (other, 'not our name'), (notours, "the CLI's own name shape")):
            self.assertTrue(q.exists(), why)
        self.assertTrue(link.is_symlink(), 'a link is never removed')


class Collaborators(Case):
    """This machine's accounts, not one person's. Anyone who can open this Studio adds, uses, removes, signs out and signs in again any account,
    and sees, finishes, cancels or replaces a sign-in someone else started. Who added an account (accounts.json addedBy) and who started a
    sign-in (by) are records, never permissions."""
    OWNER, BO = 'owner@example.invalid', 'bo@example.invalid'
    def as_(self, actor, owner):
        return BS.Box(self.tmp / 'box-a', 'box-a', socket=self.sock, claude=str(BIN / 'claude'), codex=str(BIN / 'codex'), env=self.env,
                      actor=actor, actor_owner=owner, **self.homes)
    def as_account(self, uuid, email):
        self.fx.mkdir(parents=True, exist_ok=True); (self.fx / 'claude-account.txt').write_text(f'{uuid} {email}')
    def add(self, b, uuid, email, by):
        self.as_account(uuid, email); v = b.start('claude', by=by)
        a = b.submit(v['attemptId'], f"AUTHCODE#{FAC._url_state(v['link'])}")['attempt']
        self.assertEqual(a['status'], 'verified'); return a['accountId']
    def ids(self, b): return {a['accountId']: a for a in b.accounts('claude')}
    def never_not_yours(self, f):
        """f may still be refused for another reason (nothing to sign out, say), never because someone else owns the account."""
        try: return f()
        except FAC.Refused as e: self.assertNotEqual(getattr(e, 'kind', None), 'not_yours', str(e))

    def test_a_collaborator_adds_signs_in_and_signs_out_their_own_account_and_uses_anyones(self):
        owner, bo = self.as_(self.OWNER, True), self.as_(self.BO, False)
        A = self.add(owner, 'uuid-A', 'a@example.invalid', self.OWNER)
        B = self.add(bo, 'uuid-B', 'b@example.invalid', self.BO)
        self.assertEqual((self.ids(bo)[A]['addedBy'], self.ids(bo)[B]['addedBy']), (self.OWNER, self.BO))
        bo.use(B); self.assertTrue(self.ids(bo)[B]['active'], 'Use on their own account')
        bo.use(A); self.assertTrue(self.ids(bo)[A]['active'], "Use on an account someone else added")
        so = bo.signout(B)['signedOut']; self.assertEqual(so['accountId'], B)
        self.assertNotIn(B, self.ids(bo))

    def test_a_collaborator_signs_in_again_signs_out_and_removes_an_account_someone_else_added(self):
        owner, bo = self.as_(self.OWNER, True), self.as_(self.BO, False)
        A = self.add(owner, 'uuid-A', 'a@example.invalid', self.OWNER)
        B = self.add(bo, 'uuid-B', 'b@example.invalid', self.BO); bo.use(B)
        self.assertEqual(self.ids(bo)[A]['addedBy'], self.OWNER, 'who added it stays on record')
        r = bo.start('claude', mode='reauth', account=A, by=self.BO); self.assertTrue(r['attemptId'], 'signing in again to the owner\'s account')
        bo.cancel(r['attemptId'])
        so = bo.signout(A)['signedOut']; self.assertEqual(so['accountId'], A); self.assertNotIn(A, self.ids(bo))
        # And a third person changes the collaborator's.
        self.as_('cy@example.invalid', False).use(B); bo2 = self.as_('cy@example.invalid', False)
        self.assertEqual(bo2.signout(B)['signedOut']['accountId'], B)

    def test_an_account_added_outside_this_page_is_anyones_to_change(self):
        owner, bo = self.as_(self.OWNER, True), self.as_(self.BO, False)
        X = self.add(self.as_(None, True), 'uuid-X', 'x@example.invalid', None)   # added with no verified person (Core, the CLI, an older page)
        Y = self.add(owner, 'uuid-Y', 'y@example.invalid', self.OWNER)
        self.assertIsNone(self.ids(bo)[X]['addedBy'])
        bo.use(Y)
        bo.remove(X); self.assertNotIn(X, self.ids(bo))

    def test_anyone_who_can_open_the_studio_signs_out_the_other_sign_in(self):
        self.never_not_yours(lambda: self.as_(self.BO, False).signout_other('claude'))

    def test_anyone_who_can_open_the_studio_cancels_or_replaces_a_sign_in_someone_else_started(self):
        owner, bo = self.as_(self.OWNER, True), self.as_(self.BO, False)
        self.as_account('uuid-A', 'a@example.invalid')
        v = owner.start('claude', by=self.OWNER)
        self.assertEqual(bo.cancel(v['attemptId'])['status'], 'canceled', "the owner's, canceled by a collaborator")
        v = owner.start('claude', by=self.OWNER)
        w = bo.start('claude', replaces=v['attemptId'], by=self.BO)
        self.assertEqual(owner._get(v['attemptId'])['status'], 'superseded'); self.assertEqual(owner._get(w['attemptId'])['by'], self.BO)

    def test_a_collaborator_sees_and_finishes_someone_elses_sign_in(self):
        owner, bo = self.as_(self.OWNER, True), self.as_(self.BO, False)
        self.as_account('uuid-A', 'a@example.invalid')
        v = owner.start('claude', by=self.OWNER)
        seen = {x['attemptId']: x for x in bo.list()}[v['attemptId']]
        self.assertEqual(seen['by'], self.OWNER, 'who started it is shown')
        self.assertTrue(seen['link'] and seen['takesPastedCode'] and seen['canCancel'], 'every step, for anyone who can open this Studio')
        a = bo.submit(v['attemptId'], f"AUTHCODE#{FAC._url_state(v['link'])}")['attempt']
        self.assertEqual(a['status'], 'verified'); self.assertIn(a['accountId'], self.ids(owner))
        self.assertEqual(self.ids(owner)[a['accountId']]['addedBy'], self.BO, 'the finisher is recorded as who added it, never the starter')
        # A Codex device sign-in: its link and code are shown to anyone who can open this Studio, and anyone cancels it.
        c = owner.start('codex', by=self.OWNER)
        seen = {x['attemptId']: x for x in bo.list()}[c['attemptId']]
        self.assertEqual(seen['by'], self.OWNER); self.assertTrue(seen['link'])
        self.assertEqual(bo.cancel(c['attemptId'])['status'], 'canceled')

    def test_a_plain_add_never_ends_someone_elses_open_sign_in(self):
        owner, bo = self.as_(self.OWNER, True), self.as_(self.BO, False)
        self.as_account('uuid-A', 'a@example.invalid')
        v = owner.start('claude', by=self.OWNER)
        with self.assertRaises(FAC.Refused) as e: bo.start('claude', by=self.BO)
        self.assertEqual((e.exception.code, getattr(e.exception, 'kind', None)), (409, 'other_signin_open'))
        self.assertIn('owner@example.invalid is signing in to Claude', str(e.exception))
        self.assertEqual(owner._get(v['attemptId'])['status'], 'waiting', "the owner's sign-in goes on")
        self.assertTrue(bo.start('codex', by=self.BO)['attemptId'], 'another provider is free')
        with self.assertRaises(FAC.Refused) as e: owner.start('codex', by=self.OWNER)
        self.assertIn('bo@example.invalid is signing in to Codex', str(e.exception), "the owner's plain Add doesn't end it either")
        # Their own open sign-in: a new start replaces it, as before.
        w = owner.start('claude', by=self.OWNER)
        self.assertEqual(owner._get(v['attemptId'])['status'], 'superseded'); self.assertEqual(owner._get(w['attemptId'])['status'], 'waiting')
        # An expired link doesn't hold anyone up.
        owner._update(w['attemptId'], expiresAt='2000-01-01T00:00:00Z')
        self.assertTrue(bo.start('claude', by=self.BO)['attemptId'])

    def test_the_owner_can_explicitly_replace_a_collaborators_open_sign_in(self):
        owner, bo = self.as_(self.OWNER, True), self.as_(self.BO, False)
        self.as_account('uuid-B', 'b@example.invalid')
        v = bo.start('claude', by=self.BO)
        w = owner.start('claude', replaces=v['attemptId'], by=self.OWNER)
        self.assertEqual(owner._get(v['attemptId'])['status'], 'superseded'); self.assertEqual(owner._get(w['attemptId'])['by'], self.OWNER)

    def test_codex_accounts_follow_the_same_rule(self):
        owner, bo = self.as_(self.OWNER, True), self.as_(self.BO, False)
        meta = {'codex-0123456789ab': {'label': 'o@example.invalid', 'addedBy': self.OWNER}}
        owner.home.mkdir(parents=True, exist_ok=True); (owner.home / 'accounts.json').write_text(json.dumps(meta))
        self.never_not_yours(lambda: bo.signout('codex-0123456789ab'))
        self.never_not_yours(lambda: bo.remove('codex-0123456789ab'))

    def test_who_is_acting_from_the_environment(self):
        self.assertEqual(BS.actor_of({}), {'actor': None, 'actor_owner': True}, 'the operator at the command line')
        self.assertEqual(BS.actor_of({'SIGNIN_BY': self.OWNER, 'SIGNIN_OWNER': '1'})['actor_owner'], True)
        self.assertEqual(BS.actor_of({'SIGNIN_BY': self.BO, 'SIGNIN_OWNER': '0'})['actor_owner'], False)
        self.assertEqual(BS.actor_of({'SIGNIN_BY': self.BO})['actor_owner'], False, 'a person named without the flag is never the owner')
        self.assertEqual(BS.actor_of({'SIGNIN_OWNER': 'yes'})['actor_owner'], False, 'only exactly 1 is the owner')

    def test_CONTROL_with_SIGNIN_OWNER_unset_the_actor_is_the_owner(self):
        owner = self.as_(self.OWNER, True)
        A = self.add(owner, 'uuid-A', 'a@example.invalid', 'someone@example.invalid'); B = self.add(owner, 'uuid-B', 'b@example.invalid', None)
        owner.use(B)
        legacy = BS.Box(self.tmp / 'box-a', 'box-a', socket=self.sock, claude=str(BIN / 'claude'), codex=str(BIN / 'codex'), env=self.env, **self.homes)
        legacy.remove(A); self.assertNotIn(A, self.ids(legacy))


if __name__ == '__main__':
    unittest.main()
