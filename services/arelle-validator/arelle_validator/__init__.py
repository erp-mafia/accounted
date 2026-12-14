"""The Arelle validation service behind Accounted's connected filing.

The rule itself (what Arelle is asked and what fails a document) lives in
scripts/validate-ixbrl.mjs. This package runs the same check for the hosted
application, which has no Python runtime of its own.
"""

# Raised when the rule changes: it is stored with every verdict the application keeps.
SERVICE_VERSION = "2"
