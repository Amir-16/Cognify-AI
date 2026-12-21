import pytest

from cognify_ai.domain.retry import DeadLetter, Retry, decide


def test_backoff_doubles_each_attempt() -> None:
    delays = []
    for attempt in (1, 2, 3, 4):
        decision = decide(attempt, max_attempts=5, base_delay_s=30, jitter=lambda: 1.0)
        assert isinstance(decision, Retry)
        assert decision.next_attempt == attempt + 1
        delays.append(decision.delay_s)
    assert delays == [30, 60, 120, 240]


def test_jitter_stays_between_half_and_full_delay() -> None:
    low = decide(2, max_attempts=5, base_delay_s=30, jitter=lambda: 0.0)
    high = decide(2, max_attempts=5, base_delay_s=30, jitter=lambda: 1.0)
    assert isinstance(low, Retry) and isinstance(high, Retry)
    assert (low.delay_s, high.delay_s) == (30, 60)


def test_dead_letters_after_the_last_attempt() -> None:
    assert isinstance(decide(5, max_attempts=5, base_delay_s=30), DeadLetter)
    assert isinstance(decide(9, max_attempts=5, base_delay_s=30), DeadLetter)


def test_delay_is_capped() -> None:
    decision = decide(10, max_attempts=20, base_delay_s=30, max_delay_s=600, jitter=lambda: 1.0)
    assert isinstance(decision, Retry)
    assert decision.delay_s == pytest.approx(600)
