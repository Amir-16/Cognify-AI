"""Retry policy for transient failures (guidelines §9). Pure, so it is unit-tested."""

import random
from collections.abc import Callable
from dataclasses import dataclass


@dataclass(frozen=True, slots=True)
class Retry:
    next_attempt: int
    delay_s: float


@dataclass(frozen=True, slots=True)
class DeadLetter:
    pass


def decide(
    attempt: int,
    *,
    max_attempts: int,
    base_delay_s: float,
    jitter: Callable[[], float] = random.random,
    max_delay_s: float = 3600.0,
) -> Retry | DeadLetter:
    """`attempt` is the attempt that just failed (1-based).

    Exponential backoff with "equal jitter": base * 2^(attempt-1), randomised to
    50-100% of that and capped. Jitter keeps a burst of failed documents from
    retrying at the same instant.
    """
    if attempt >= max_attempts:
        return DeadLetter()
    ceiling = min(base_delay_s * (2 ** (attempt - 1)), max_delay_s)
    return Retry(next_attempt=attempt + 1, delay_s=ceiling * (0.5 + 0.5 * jitter()))
