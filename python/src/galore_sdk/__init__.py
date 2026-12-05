"""Galore SDK: check every AI trade against a person's rules before it reaches the brokerage.

Galore is trygalore.com. This package talks to its hosted practice API, which needs no key or account:

    from galore_sdk import Galore

    galore = Galore()
    start = galore.example_rules()
    result = galore.check(start["agent"], start["rules"], start["order"])
    print(result["decision"], result["summary"])

Real trades go through the live MCP connector at https://connect.trygalore.com/mcp. The same rules and order objects
work there; the person signs in and approves the rules in their own browser.
"""

from .client import (
    DEFAULT_BASE_URL,
    DISCLOSURE,
    LIVE_MCP_URL,
    SITE_MCP_URL,
    Galore,
    GaloreError,
    check,
    example_rules,
    make_order,
    make_rules,
)

__all__ = ["Galore", "GaloreError", "check", "example_rules", "make_order", "make_rules", "DEFAULT_BASE_URL", "LIVE_MCP_URL", "SITE_MCP_URL"]
__version__ = "0.1.0"
