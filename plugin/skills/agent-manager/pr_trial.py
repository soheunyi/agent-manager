"""Private review-writer boundary for a stopped local trial. No public CLI."""
import sqlite3
from contextlib import closing
from uuid import UUID

import pr_review as reviews


def _require(value):
    if not value:
        raise ValueError("unconfirmed local review handover")


def _profile(instance, workstream, epoch):
    _require(str(UUID(instance)) == instance and str(UUID(workstream)) == workstream)
    _require(type(epoch) is int and 0 < epoch < 2**31 and epoch % 2 == 1)
    path = reviews.ROOT / "writer" / "authority.db"
    with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True, timeout=0)) as db:
        db.execute("pragma trusted_schema=off")
        _require(db.execute("pragma user_version").fetchone()[0] == epoch)
        rows = db.execute("select instance,workstream,generation,phase from local_dispatch_mode").fetchall()
        _require(len(rows) == 1 and rows[0][:3] == (instance, workstream, epoch))
        return rows[0][3]


def _exists(db, table):
    return bool(db.execute("select 1 from sqlite_master where name=? and type='table'", (table,)).fetchone())


def _settled(db):
    reviews.require_settled_merges(db)
    # Pending work and existing holds follow the writer. A potentially live
    # dispatch, publication or delivery must be reconciled before a transfer.
    _require(not db.execute("select 1 from heads where state in ('reserved','running','posting')").fetchone())
    _require(not db.execute("select 1 from deliveries where state!='done'").fetchone())
    if _exists(db, "paired_reviews"):
        _require(not any(reviews.pair_waits(db, *row) for row in db.execute(
            "select pr,sha from paired_reviews where state in ('reserved','running')").fetchall()))
    if _exists(db, "second_opinions"):
        _require(not db.execute("select 1 from second_opinions where state!='saved'").fetchone())


def change(instance, workstream, epoch, operation):
    """The caller holds the profile reservation. Inspect its committed phase
    while the next phase is still uncommitted. One receipt per trial permits
    resuming a stopped transition after the review commit but before its reply.
    """
    phase = _profile(instance, workstream, epoch)
    # A trial must never replace a lost authoritative ledger with a new one.
    ledger = reviews.ROOT / "reviews" / "pr-review.db"
    _require(not ledger.is_symlink() and ledger.is_file() and ledger.stat().st_size > 0)
    with closing(sqlite3.connect(ledger.as_uri() + "?mode=ro", uri=True, timeout=0)) as existing:
        _require(all(_exists(existing, table) for table in ("heads", "reviews", "deliveries", "round_holds")))
    _require((operation, phase) in (("activate", "staged"), ("rollback", "staged"),
                                    ("rollback", "draining"), ("drain", "active"), ("verify", "active"), ("verify", "draining")))
    with reviews.ledger() as db:
        db.execute("begin immediate")
        try:
            _require(phase == _profile(instance, workstream, epoch))
            current, writer, scope, generation = reviews._review_writer(db)
            _require(not generation or scope == workstream)
            prior = None
            if _exists(db, "review_trial"):
                rows = db.execute("select instance,epoch,mode,generation from review_trial where repo=?",
                                  (reviews.REPO,)).fetchall()
                _require(len(rows) == 1)
                prior = tuple(rows[0])
                _require(prior[2:] == (current, generation))
            same = prior is not None and prior[:2] == (instance, epoch)
            if operation in ("verify", "drain"):
                _require(same and current == "server")
                if operation == "drain":
                    _settled(db)
            else:
                target = "server" if operation == "activate" else "coordinator"
                if same and current == target:
                    pass  # A lost receipt, never a second transfer.
                elif current == "coordinator" and not same:
                    _require(prior is None or prior[1] < epoch)
                    if operation == "rollback":
                        _require(phase == "staged")
                        db.rollback()
                        return None  # Interrupted before the first transfer.
                else:
                    _require(same and operation == "rollback" and current == "server")
                if current != target:
                    _settled(db)
                    # Review instance is stable across trials. The local
                    # instance and epoch bind a single staging operation.
                    writer = writer or instance
                    generation = reviews._transfer_locked(db, writer, workstream, generation, target)
                    db.execute("""create table if not exists review_trial(
                      repo text primary key, instance text not null, epoch integer not null,
                      mode text not null, generation integer not null) strict""")
                    db.execute("insert or replace into review_trial values(?,?,?,?,?)",
                               (reviews.REPO, instance, epoch, target, generation))
            db.commit()
        except Exception:
            db.rollback()
            raise
        return dict(instance=writer, workstream=workstream, generation=generation)
