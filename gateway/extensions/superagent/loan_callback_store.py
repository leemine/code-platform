"""Persistent, fixed-fixture joint-loan callback exercise. All notifications go to MockSender."""

import sqlite3
import time
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path
from uuid import uuid4

FIXTURES = {"A": ("CB-A-001", 60000), "B": ("CB-B-001", 60000)}
CLAIM_SECONDS = 30


def now():
    return datetime.now(timezone.utc).isoformat(timespec="microseconds")


def connect(path):
    db = sqlite3.connect(path, timeout=15)
    db.row_factory = sqlite3.Row
    db.execute("PRAGMA foreign_keys=ON")
    return db


class MockSender:
    """A separate receipt database plays the part of the idempotent recipient."""

    def __init__(self, path):
        self.path = path
        with closing(connect(path)) as db:
            db.execute("""CREATE TABLE IF NOT EXISTS deliveries (
                event_key TEXT PRIMARY KEY, receipt TEXT UNIQUE NOT NULL, delivered_at TEXT NOT NULL
            )""")

    def send(self, key, fail):
        with closing(connect(self.path)) as db, db:
            db.execute("BEGIN IMMEDIATE")
            existing = db.execute("SELECT receipt FROM deliveries WHERE event_key=?", (key,)).fetchone()
            if existing:
                return existing["receipt"]
            if fail:
                raise ConnectionError("MockSender injected a first-attempt delivery failure")
            receipt = "mock-" + uuid4().hex
            db.execute("INSERT INTO deliveries VALUES (?, ?, ?)", (key, receipt, now()))
            return receipt


class LoanStore:
    def __init__(self, path):
        self.path = Path(path)
        self.sender = MockSender(self.path.with_name(self.path.name + ".sender.sqlite"))
        with closing(connect(self.path)) as db:
            db.executescript("""
                CREATE TABLE IF NOT EXISTS ledger (
                    event_key TEXT PRIMARY KEY, party TEXT NOT NULL, callback_id TEXT NOT NULL,
                    amount INTEGER NOT NULL CHECK (amount>0), booked_at TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS outbox (
                    event_key TEXT PRIMARY KEY REFERENCES ledger(event_key),
                    status TEXT NOT NULL, fail_first INTEGER NOT NULL, attempt INTEGER NOT NULL DEFAULT 0,
                    claim_until REAL, receipt TEXT UNIQUE
                );
                CREATE TABLE IF NOT EXISTS attempts (
                    event_key TEXT NOT NULL REFERENCES outbox(event_key), number INTEGER NOT NULL,
                    started TEXT NOT NULL, ended TEXT, result TEXT NOT NULL, detail TEXT,
                    PRIMARY KEY (event_key, number)
                );
            """)

    @staticmethod
    def _key(party):
        if not isinstance(party, str) or party not in FIXTURES:
            raise ValueError("未知资金方，请选择 A 或 B")
        return f"{party}:{FIXTURES[party][0]}"

    def callback(self, party, fail_once=False):
        key = self._key(party)
        if type(fail_once) is not bool:
            raise ValueError("failOnce 必须是布尔值")
        callback_id, amount = FIXTURES[party]
        with closing(connect(self.path)) as db, db:
            db.execute("BEGIN IMMEDIATE")
            inserted = db.execute(
                "INSERT INTO ledger VALUES (?, ?, ?, ?, ?) ON CONFLICT(event_key) DO NOTHING",
                (key, party, callback_id, amount, now()),
            ).rowcount
            if inserted:
                db.execute("INSERT INTO outbox(event_key,status,fail_first) VALUES (?,'PENDING',?)", (key, fail_once))
        if inserted:
            self._deliver(key, retry=False)
        return {"duplicate": not inserted, "state": self.state()}

    def retry(self, party):
        key = self._key(party)
        claimed = self._deliver(key, retry=True)
        return {"duplicate": not claimed, "state": self.state()}

    def _deliver(self, key, retry):
        # Hold the ledger write lock only while claiming or acknowledging the attempt.
        with closing(connect(self.path)) as db, db:
            db.execute("BEGIN IMMEDIATE")
            message = db.execute("SELECT * FROM outbox WHERE event_key=?", (key,)).fetchone()
            if not message:
                raise ValueError("没有该资金方的到账记录")
            status = message["status"]
            if status == "SENT" or (status == "FAILED" and not retry):
                return False
            if status == "SENDING":
                if message["claim_until"] > time.time():
                    return False
                db.execute(
                    "UPDATE attempts SET ended=?,result='EXPIRED' WHERE event_key=? AND number=?",
                    (now(), key, message["attempt"]),
                )
            number = message["attempt"] + 1
            db.execute(
                "UPDATE outbox SET status='SENDING',attempt=?,claim_until=? WHERE event_key=?",
                (number, time.time() + CLAIM_SECONDS, key),
            )
            db.execute("INSERT INTO attempts VALUES (?, ?, ?, NULL, 'SENDING', NULL)", (key, number, now()))
        receipt = None
        try:
            receipt = self.sender.send(key, fail=bool(message["fail_first"] and number == 1))
            result, detail = "SENT", receipt
        except ConnectionError as exc:
            result, detail = "FAILED", str(exc)
        with closing(connect(self.path)) as db, db:
            # A timed-out attempt cannot overwrite the outcome of a later owner.
            updated = db.execute(
                "UPDATE outbox SET status=?,receipt=?,claim_until=NULL WHERE event_key=? AND attempt=? AND status='SENDING'",
                (result, receipt, key, number),
            ).rowcount
            if updated:
                db.execute(
                    "UPDATE attempts SET ended=?,result=?,detail=? WHERE event_key=? AND number=?",
                    (now(), result, detail, key, number),
                )
        return True

    def state(self):
        with closing(connect(self.path)) as db:
            db.execute("BEGIN")
            events = []
            for row in db.execute("""
                SELECT l.event_key AS eventKey, l.party, l.callback_id AS callbackId, l.amount,
                       l.booked_at AS bookedAt, o.status, o.attempt AS attempts, o.receipt
                FROM ledger AS l JOIN outbox AS o ON o.event_key=l.event_key ORDER BY l.rowid
            """):
                event = dict(row)
                event["attemptLog"] = [dict(a) for a in db.execute(
                    "SELECT number,started,ended,result,detail FROM attempts WHERE event_key=? ORDER BY number",
                    (row["eventKey"],),
                )]
                events.append(event)
        return {
            "total": sum(event["amount"] for event in events),
            "notices": sum(event["status"] == "SENT" and event["receipt"] is not None for event in events),
            "events": events,
        }
