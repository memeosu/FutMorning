"""A run of bot.py: who is due, what is skipped, and what happens when something fails.

Everything the run reaches outside this module (the Worker, the primary source, Telegram) is replaced;
the planning and the order of the steps are the real code."""
from datetime import datetime

import pytest

from factories import BARCA, REAL, at, timedelta, user
from futmorning import cli
from futmorning.ledger import Ledger

KO = at("2026-11-29T20:00:00+00:00")  # 04:00 Singapore
NOW = at("2026-11-30T01:00:00+00:00")  # 09:00 Singapore: 5 hours after kickoff, still delivering


def match(kickoff=KO, match_id=4002, teams=(REAL,)):
    return {"kickoff": kickoff, "match_id": match_id, "teams": set(teams),
            "key": kickoff.strftime("%Y%m%dT%H%M") + f"-{match_id}"}


class Run:
    """The fakes for one run, and what they saw."""

    def __init__(self, monkeypatch, users, matches=(), rows=(), state=None, now=NOW, argv=(), broken=()):
        self.users, self.matches, self.state = users, list(matches), state if state is not None else {}
        self.built, self.delivered, self.digests, self.finds, self.alerts = [], [], [], [], []
        self.saved_state = self.saved_messages = self.pictures = 0
        self.order, self.backfills = [], []
        self.ledger = Ledger(rows)
        self.broken = set(broken)

        class Clock(datetime):
            @classmethod
            def now(cls, tz=None):
                return now

        class FakeLedger(Ledger):
            @classmethod
            def load(cls, days=4):
                return run.ledger

        run = self
        fakes = {
            "datetime": Clock, "BOT_API": "https://worker.example", "Ledger": FakeLedger,
            "load_config": lambda: {}, "load_users": lambda: list(self.users),
            "load_state": lambda: self.state, "save_state": lambda s: self._count("saved_state"),
            "load_channels": lambda: None, "save_channels": lambda: None, "save_usage": lambda: None,
            "save_messages": lambda: self._count("saved_messages"),
            "refresh_images": lambda users, cfg, dry: self._count("pictures"),
            "find_matches": self._find, "build_match": self._build, "deliver": self._deliver,
            "add_context": lambda built: self.order.append("context"),
            "fill_gaps": lambda built: self.order.append("gaps"),
            "save_built": lambda built: self.order.append("history"),
            "deliver_analyses": lambda *a: self.order.append("analyses"),
            "backfill": lambda users, dry: self.backfills.append(([u["chat_id"] for u in users], dry)),
            "send_digest": lambda u, items, cfg, dry: self.digests.append((u["chat_id"], [c["key"] for c, _ in items])),
            "tg_send": lambda text, chat, dry=False: self.alerts.append((chat, text)),
            "primary_match": lambda mid: {"general": {"matchTimeUTCDate": KO.isoformat()}},
        }
        for name, value in fakes.items():
            monkeypatch.setattr(cli, name, value)
        monkeypatch.setattr("sys.argv", ["bot.py", *argv])

    def _count(self, name):
        setattr(self, name, getattr(self, name) + 1)

    def _find(self, users, since, until):
        self.finds.append(([u["chat_id"] for u in users], since, until))
        return [m for m in self.matches if since <= m["kickoff"] <= until]

    def _build(self, c, recipients, cfg, state, ledger, force):
        if c["key"] in self.broken:
            raise ValueError("the primary source sent nonsense")
        self.built.append((c["key"], [u["chat_id"] for u in recipients], force, ledger.offline))
        return {"m": {"league": ""}}

    def _deliver(self, built, users, cfg, ledger, persist, force, dry):
        self.delivered.append(([c["key"] for c, _, _ in built], dry))
        self.order.append("cards")


@pytest.fixture
def env(monkeypatch):
    monkeypatch.setenv("TELEGRAM_CHAT_ID", "1")
    monkeypatch.setenv("TELEGRAM_BOT_TOKEN", "123:secret")
    return monkeypatch


def sent(chat, kind, key=match()["key"]):
    return {"match": key, "chat": chat, "kind": kind, "status": "sent"}


# --- the hourly run -------------------------------------------------------------------------------

def test_a_finished_match_goes_to_everyone_who_follows_the_team(env):
    london = user("2", tz="Europe/London")  # 20:00 London: an evening match there
    r = Run(env, [user("1"), london], [match()])
    cli.main()
    assert r.built == [(match()["key"], ["1", "2"], False, False)]
    assert r.delivered == [([match()["key"]], False)]
    assert (r.saved_state, r.saved_messages, r.pictures) == (1, 1, 1)


def test_a_match_is_sent_whatever_time_it_kicked_off(env):
    evening = match(at("2026-11-29T14:00:00+00:00"), 4001)  # 22:00 Singapore
    late = match(at("2026-11-29T16:30:00+00:00"), 4003)     # 00:30 Singapore
    r = Run(env, [user("1")], [evening, late, match()])
    cli.main()
    assert [b[0] for b in r.built] == [evening["key"], late["key"], match()["key"]]


def test_a_match_over_twelve_hours_ago_is_left_alone(env):
    r = Run(env, [user("1")], [match()], now=KO + timedelta(hours=12))
    cli.main()
    assert r.built == []


def test_with_a_time_window_only_kickoffs_inside_it_are_sent(env):
    early = match(at("2026-11-29T16:30:00+00:00"), 4001)  # 00:30 Singapore, the window opens at 01:00
    windowed = user("1", window_on=True)                  # 01:00-08:00
    london = user("2", tz="Europe/London", start="00:00", end="08:00", window_on=True)  # 20:00 London: outside
    r = Run(env, [windowed, london, user("3")], [early, match()])
    cli.main()
    assert r.built == [(early["key"], ["3"], False, False), (match()["key"], ["1", "3"], False, False)]


def test_with_a_time_window_nothing_is_looked_up_outside_its_delivery_time(env):
    r = Run(env, [user("1", window_on=True)], [match()], now=at("2026-11-29T14:00:00+00:00"))  # 22:00 Singapore
    cli.main()
    assert r.finds == [] and r.built == [] and r.delivered == []


def test_people_without_a_team_are_left_out(env):
    nobody = user("2", teams=())
    r = Run(env, [user("1"), nobody], [match()])
    cli.main()
    assert [chats for chats, _, _ in r.finds] == [["1"]]


def test_a_match_not_yet_finished_waits(env):
    r = Run(env, [user("1")], [match()], now=KO + timedelta(minutes=100))  # under FINISH_AFTER (105 min)
    cli.main()
    assert r.built == []


def test_a_match_everyone_has_is_skipped(env):
    r = Run(env, [user("1")], [match()], rows=[sent("1", "report"), sent("1", "link")])
    cli.main()
    assert r.built == []


def test_a_match_with_the_report_but_no_link_or_video_yet_is_built_again(env):
    r = Run(env, [user("1")], [match()], rows=[sent("1", "report")])
    cli.main()
    assert [b[0] for b in r.built] == [match()["key"]]


def test_a_sent_link_doesnt_end_the_wait_for_a_video_still_expected(env):
    rows = [sent("1", "report"), sent("1", "link")]
    r = Run(env, [user("1")], [match()], rows=rows, state={match()["key"]: {"expect_video": True}})
    cli.main()
    assert len(r.built) == 1
    # once VIDEO_WAIT (8 h) after kickoff is over, the link is enough
    r = Run(env, [user("1")], [match()], rows=rows, state={match()["key"]: {"expect_video": True}},
            now=KO + timedelta(hours=8, minutes=1))
    cli.main()
    assert r.built == []


def test_a_sent_video_is_enough_even_while_more_may_come(env):
    rows = [sent("1", "report"), {"match": match()["key"], "chat": "1", "kind": "video", "item": "v1", "status": "sent"}]
    r = Run(env, [user("1")], [match()], rows=rows, state={match()["key"]: {"expect_video": True}})
    cli.main()
    assert r.built == []


def test_two_new_results_for_someone_get_a_digest_first(env):
    both = user("1", teams=((REAL, "Real Madrid"), (BARCA, "Barcelona")))
    other = match(KO + timedelta(hours=1), 4010, teams=(BARCA,))
    r = Run(env, [both, user("2")], [match(), other])
    cli.main()
    assert r.digests == [("1", [match()["key"], other["key"]])]  # chat 2 has only one new result


def test_no_digest_for_results_already_reported(env):
    both = user("1", teams=((REAL, "Real Madrid"), (BARCA, "Barcelona")))
    other = match(KO + timedelta(hours=1), 4010, teams=(BARCA,))
    r = Run(env, [both], [match(), other], rows=[sent("1", "report")])
    cli.main()
    assert r.digests == []


def test_the_order_of_a_run(env):
    r = Run(env, [user("1")], [match()])
    cli.main()
    assert r.order == ["context", "cards", "history", "analyses", "gaps"]


# --- failures -------------------------------------------------------------------------------------

def test_one_bad_match_doesnt_stop_the_others_and_the_run_still_fails(env):
    bad = match(KO + timedelta(hours=1), 4010)
    r = Run(env, [user("1")], [bad, match()], broken={bad["key"]})
    with pytest.raises(RuntimeError, match=f"{bad['key']}: ValueError: the primary source sent nonsense"):
        cli.main()
    assert r.delivered == [([match()["key"]], False)]
    assert r.saved_state == 1  # what was done is kept


def test_a_failed_run_alerts_the_owner_without_the_token_and_exits_red(env):
    r = Run(env, [user("1")], [match()])
    env.setattr(cli, "load_users", lambda: (_ for _ in ()).throw(OSError("Worker said no to 123:secret")))
    with pytest.raises(SystemExit) as exit_:
        cli.run()
    assert exit_.value.code == 1
    [(chat, text)] = r.alerts
    assert chat == "1" and "OSError: Worker said no to ***" in text and "123:secret" not in text


def test_nothing_a_run_prints_or_alerts_shows_a_chat_id(env, capsys):
    env.setenv("CHAT", "255000111")
    env.setattr(cli, "main", lambda: (print("sent to 255000111"), (_ for _ in ()).throw(OSError("chat 255000111 said no"))))
    alerts = []
    env.setattr(cli, "tg_send", lambda text, chat: alerts.append(text))
    with pytest.raises(SystemExit):
        cli.run()
    out = capsys.readouterr()
    assert "255000111" not in out.out + out.err + "".join(alerts)
    assert "sent to chat-" in out.out and "chat-" in out.err


def test_a_failed_dry_run_alerts_nobody(env):
    r = Run(env, [user("1")], argv=["--dry-run"])
    env.setattr(cli, "load_users", lambda: (_ for _ in ()).throw(OSError("down")))
    with pytest.raises(SystemExit):
        cli.run()
    assert r.alerts == []


def test_without_the_worker_address_the_run_refuses(env):
    Run(env, [user("1")])
    env.setattr(cli, "BOT_API", "")
    with pytest.raises(RuntimeError, match="BOT_API_URL"):
        cli.main()


# --- the options ----------------------------------------------------------------------------------

def test_dry_run_builds_and_prints_but_saves_nothing(env):
    r = Run(env, [user("1")], [match()], argv=["--dry-run"])
    cli.main()
    assert r.built == [(match()["key"], ["1"], False, True)]  # the ledger is offline
    assert r.delivered == [([match()["key"]], True)]
    assert (r.saved_state, r.saved_messages, r.pictures) == (0, 0, 0)
    assert "history" not in r.order


def test_date_tests_only_the_owner_and_resends_whatever_was_sent(env):
    r = Run(env, [user("1"), user("2")], [match()], rows=[sent("1", "report"), sent("1", "link")],
            now=at("2026-12-10T12:00:00+00:00"), argv=["--date", "2026-11-30"])
    cli.main()
    assert r.built == [(match()["key"], ["1"], True, True)]  # forced, offline: the real ledger isn't read
    assert r.saved_state == 0 and r.pictures == 0
    assert r.saved_messages == 1  # the test messages are cleared next morning too


def test_date_for_someone_who_isnt_a_user_refuses(env):
    Run(env, [user("2")], argv=["--date", "2026-11-30"])
    with pytest.raises(RuntimeError, match="isn't an approved user"):
        cli.main()


def test_match_sends_one_match_to_every_follower_whatever_their_window(env):
    london = user("2", tz="Europe/London", start="00:00", end="08:00")
    other = match(KO + timedelta(minutes=5), 9999)  # another match close by isn't sent
    r = Run(env, [user("1"), london], [match(), other], rows=[sent("1", "report")],
            now=at("2026-12-05T12:00:00+00:00"), argv=["--match", "4002"])
    cli.main()
    assert r.built == [(match()["key"], ["1", "2"], True, False)]
    assert r.digests == []


def test_match_of_no_followed_team_refuses(env):
    Run(env, [user("1")], [match(teams=(BARCA,))], argv=["--match", "4002"])
    with pytest.raises(RuntimeError, match="isn't a match of a followed team"):
        cli.main()


def test_refresh_images_only_redraws(env):
    r = Run(env, [user("1")], [match()], argv=["--refresh-images"])
    cli.main()
    assert r.pictures == 1 and r.finds == [] and r.built == []



def test_backfill_only_fills_the_history(env):
    r = Run(env, [user("1"), user("2")], [match()], argv=["--backfill"])
    cli.main()
    assert r.backfills == [(["1", "2"], False)] and r.finds == [] and r.built == [] and r.pictures == 0
