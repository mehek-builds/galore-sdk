"""HTTP client for the Galore practice API. Standard library only."""

from __future__ import annotations

import json
import math
import os
import time
import urllib.error
import urllib.request
import uuid
import sys
from typing import TYPE_CHECKING, Any, Callable, Dict, Iterable, Literal, Mapping, NewType, Optional, TypedDict, TypeVar, cast

if TYPE_CHECKING or sys.version_info >= (3, 10):
    from typing import TypeGuard
else:  # Python 3.9: TypeGuard is only an annotation here, and annotations are not evaluated.
    TypeGuard = Any

DEFAULT_BASE_URL = "https://trygalore.com/api/sandbox"
LIVE_MCP_URL = "https://connect.trygalore.com/mcp"
SITE_MCP_URL = "https://trygalore.com/mcp"
USER_AGENT = "galore-sdk-python/0.2.0"
# The live disclosure. The service still accepts the older limit-only text, so rules saved with it keep working.
DISCLOSURE = "Existing connection. Every order goes to the broker with a price cap. Broker approvals remain in force. No guaranteed fill or autonomous stop protection."

Json = Dict[str, Any]
T = TypeVar("T")

# NewType is the identity at runtime. A branded value is still a float or a str.
Usd = NewType("Usd", float)
Quantity = NewType("Quantity", float)
Price = NewType("Price", float)
Origin = NewType("Origin", str)
ApiKey = NewType("ApiKey", str)


class AllowedDecision(TypedDict):
    kind: Literal["allowed"]


class BlockedDecision(TypedDict):
    kind: Literal["stopped", "held", "needs_person"]


Decision = AllowedDecision | BlockedDecision


def decision_of(value: object) -> Optional[Decision]:
    """The practice check's decision string, as an object. Anything else is not allowed."""
    if value == "allowed":
        return {"kind": "allowed"}
    if value == "stopped":
        return {"kind": "stopped"}
    if value == "held":
        return {"kind": "held"}
    if value == "needs_person":
        return {"kind": "needs_person"}
    return None


def is_allowed(decision: Optional[Decision]) -> TypeGuard[AllowedDecision]:
    return decision is not None and decision["kind"] == "allowed"


def order_if_allowed(decision: Optional[Decision], send: Callable[[], T]) -> T:
    """Runs send only for an allowed decision. The bot connector does not call this."""
    if not is_allowed(decision):
        raise GaloreError("This check did not allow the trade.")
    return send()


class GaloreError(Exception):
    """Raised when the API refuses a request. ``field`` names the bad input, when there is one."""

    def __init__(self, message: str, *, status: Optional[int] = None, code: Optional[str] = None, field: Optional[str] = None, body: Any = None):
        super().__init__(message)
        self.status = status
        self.code = code
        self.field = field
        self.body = body


class Galore:
    """Client for Galore's hosted practice API.

    Args:
        base_url: Defaults to ``GALORE_BASE_URL`` or https://trygalore.com/api/sandbox.
        timeout: Seconds per request.
    """

    def __init__(self, base_url: Optional[str] = None, timeout: float = 15.0):
        self.base_url = (base_url or os.environ.get("GALORE_BASE_URL") or DEFAULT_BASE_URL).rstrip("/")
        self.timeout = timeout

    def _request(self, method: str, path: str, body: Optional[Mapping[str, Any]] = None) -> Json:
        try:
            # allow_nan is on by default and emits the tokens NaN and Infinity, which are not JSON.
            # A limit that survives as null, or as those tokens, is not a limit.
            data = None if body is None else json.dumps(body, allow_nan=False).encode("utf-8")
        except ValueError:
            raise GaloreError("A number in the request is not finite") from None
        request = urllib.request.Request(
            self.base_url + path,
            data=data,
            method=method,
            headers={"Accept": "application/json", "Content-Type": "application/json", "User-Agent": USER_AGENT},
        )
        try:
            with urllib.request.urlopen(request, timeout=self.timeout) as response:
                raw = response.read().decode("utf-8")
            try:
                return cast(Json, json.loads(raw))
            except ValueError:
                raise GaloreError(f"Expected JSON from {self.base_url}, got: {raw[:200]}") from None
        except urllib.error.HTTPError as error:
            raw = error.read().decode("utf-8", "replace")
            try:
                payload = json.loads(raw)
            except ValueError:
                payload = {"error": {"message": raw or error.reason}}
            detail = payload.get("error", {}) if isinstance(payload, dict) else {}
            raise GaloreError(detail.get("message") or f"HTTP {error.code}", status=error.code, code=detail.get("code"), field=detail.get("field"), body=payload) from None
        except urllib.error.URLError as error:
            raise GaloreError(f"Could not reach {self.base_url}: {error.reason}") from None
        except (TimeoutError, OSError) as error:
            raise GaloreError(f"Could not reach {self.base_url}: {error}") from None

    def overview(self) -> Json:
        """What the practice API is, with a working example."""
        return self._request("GET", "")

    def example_rules(self) -> Json:
        """A valid request body: ``{"agent": ..., "rules": ..., "order": ...}``. The order is good for one minute."""
        return self._request("GET", "/example-rules")

    def check(self, agent: str, rules: Mapping[str, Any], order: Mapping[str, Any], context: Optional[Mapping[str, Any]] = None) -> Json:
        """Check one trade by ``agent`` (the AI sending it) against rules.

        ``rules`` and ``order`` follow the live draft_existing_permissions and submit_existing_order schemas; see make_rules and make_order.

        Returns a dict with ``decision`` (``allowed``, ``stopped``, ``held`` or ``needs_person``), ``summary``,
        ``orderValueUsd`` and ``checks`` (every rule with ``passed`` and ``detail``). Raises GaloreError on bad input.
        """
        body: Dict[str, Any] = {"agent": agent, "rules": dict(rules), "order": dict(order)}
        if context:
            body["context"] = dict(context)
        return self._request("POST", "/check", body)

    def openapi(self) -> Json:
        """The OpenAPI 3.1 document for this API."""
        return self._request("GET", "/openapi.json")


def make_rules(
    *,
    agents: Iterable[str],
    connection_id: str = "practice-account",
    instruments: Iterable[str],
    max_order_usd: float,
    max_daily_usd: float,
    max_quantity: float,
    max_orders_per_day: int = 10,
    sides: Iterable[str] = ("buy", "sell"),
    time_in_force: Iterable[str] = ("day",),
    days: float = 30,
    confirm_above_usd: Optional[float] = None,
    max_position_usd: Optional[float] = None,
) -> Json:
    """Build a rules dict in the live permissions shape. Live, connection_id comes from galore_connection."""
    for name, value in (
        ("max_order_usd", max_order_usd),
        ("max_daily_usd", max_daily_usd),
        ("max_quantity", max_quantity),
        ("max_orders_per_day", max_orders_per_day),
        ("days", days),
        ("confirm_above_usd", confirm_above_usd),
        ("max_position_usd", max_position_usd),
    ):
        if isinstance(value, (int, float)) and not isinstance(value, bool) and not math.isfinite(value):
            raise GaloreError(f"{name} must be a finite number")
    rules: Json = {
        "connectionId": connection_id,
        "agents": list(agents),
        "instruments": [symbol.upper() for symbol in instruments],
        "sides": list(sides),
        "timeInForce": list(time_in_force),
        "maxQuantity": Quantity(max_quantity),
        "maxOrderUsd": Usd(max_order_usd),
        "maxDailySubmittedUsd": Usd(max_daily_usd),
        "maxOrdersPerDay": max_orders_per_day,
        "maxSnapshotAgeMs": 5000,
        "expiresAt": int((time.time() + days * 86400) * 1000),
        "disclosure": DISCLOSURE,
    }
    if confirm_above_usd is not None:
        rules["confirmAboveUsd"] = Usd(confirm_above_usd)
    if max_position_usd is not None:
        rules["maxPositionUsd"] = Usd(max_position_usd)
    return rules


_UNSET: Any = object()


def make_order(
    *,
    instrument: str,
    side: str,
    quantity: Optional[float] = None,
    limit_price: Optional[float] = _UNSET,
    notional_usd: Optional[float] = None,
    order_type: Optional[str] = None,
    event_id: Optional[str] = None,
    connection_id: str = "practice-account",
    time_in_force: str = "day",
    valid_for_seconds: float = 60,
) -> Json:
    """Build an order in the live submit_existing_order shape. Keep event_id stable for retries of the same trade.

    A market or limit order: give limit_price for a limit order, leave it out for a market order (live, Galore sets a
    price cap from the brokerage's quote; on the practice API pass ``context={"marketPrice": ...}`` to check). Size it in
    shares (quantity) or dollars (notional_usd), one of the two.
    """
    if limit_price is None:
        # A limit price that is passed but empty is a bug in the caller, never a request for a market order.
        raise GaloreError("limit_price is None. Leave it out for a market order")
    if limit_price is _UNSET:
        limit_price = None
    for name, value in (("quantity", quantity), ("notional_usd", notional_usd), ("limit_price", limit_price), ("valid_for_seconds", valid_for_seconds)):
        if isinstance(value, (int, float)) and not isinstance(value, bool) and not math.isfinite(value):
            raise GaloreError(f"{name} must be a finite number")
    if (quantity is None) == (notional_usd is None):
        raise GaloreError("Give quantity (shares) or notional_usd (dollars), one of the two")
    if order_type not in (None, "market", "limit"):
        raise GaloreError("order_type must be 'market' or 'limit'")
    kind = order_type or ("market" if limit_price is None else "limit")
    if kind == "limit" and limit_price is None:
        raise GaloreError("A limit order needs limit_price. Leave order_type out for a market order")
    if kind == "market" and limit_price is not None:
        raise GaloreError("A market order takes no limit_price")
    order: Json = {
        "eventId": event_id or f"trade-{uuid.uuid4().hex[:12]}",
        "connectionId": connection_id,
        "instrument": instrument.upper(),
        "side": side,
    }
    if quantity is not None:
        order["quantity"] = Quantity(quantity)
    else:
        order["notionalUsd"] = Usd(cast(float, notional_usd))
    if limit_price is not None:
        order["limitPrice"] = Price(limit_price)
    order["orderType"] = kind
    order["timeInForce"] = time_in_force
    order["validUntil"] = int((time.time() + valid_for_seconds) * 1000)
    return order


def check(agent: str, rules: Mapping[str, Any], order: Mapping[str, Any], context: Optional[Mapping[str, Any]] = None) -> Json:
    """Shortcut for ``Galore().check(...)``."""
    return Galore().check(agent, rules, order, context)


def example_rules() -> Json:
    """Shortcut for ``Galore().example_rules()``."""
    return Galore().example_rules()
