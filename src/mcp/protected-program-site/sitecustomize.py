"""Lets every Python process of one protected program reach its query channel."""

import protected_program_query

protected_program_query.share_with_children()
