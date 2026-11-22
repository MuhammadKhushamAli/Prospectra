from typing import Any, Dict

from app.agents.email_writer_agent.email_agent import write_email
from app.core.logging_config import get_node_logger
from app.langgraph.email_writer.state.state import EmailGraphState

logger = get_node_logger("email_writer")


async def email_writer_node(state: EmailGraphState) -> Dict[str, Any]:
    """Node that generates an email using the email_agent with feedback support."""
    user_context = state.get("user_context")
    target_company = state.get("target_company")
    review_feedback = state.get("review_feedback")
    user_feedback = state.get("user_feedback")
    existing_email = state.get("existing_email")
    current_attempt = state.get("attempt", 0) + 1

    if not user_context or not target_company:
        return {"errors": state.get("errors", []) + ["Missing user_context or target_company"]}

    company_name = getattr(target_company, "name", None) or (
        target_company.get("name") if isinstance(target_company, dict) else "Unknown Company"
    )
    company_domain = getattr(target_company, "domain", None) or (
        target_company.get("domain") if isinstance(target_company, dict) else ""
    )

    try:
        email = await write_email(
            user_context=user_context,
            target_company=target_company,
            review_feedback=review_feedback,
            user_feedback=user_feedback,
            existing_email=existing_email,
        )

        body_preview = (email.body or "").strip().replace("\n", "\n    ")
        log_lines = [
            f"Company  : {company_name} ({company_domain})",
            f"Attempt  : #{current_attempt}",
            f"Feedback : {user_feedback or review_feedback or 'None'}",
            f"Subject  : {email.subject}",
            f"Body     :\n    {body_preview}",
        ]
        logger.section(
            f"[EMAIL WRITER] Outreach Email Draft Generated (#{current_attempt})",
            log_lines,
        )

        return {
            "generated_email": email,
            "attempt": current_attempt,
        }
    except Exception as e:
        logger.error(f"[EMAIL WRITER] Failed for {company_name}: {str(e)}", exc=e)
        return {
            "errors": state.get("errors", []) + [f"Email generation error: {str(e)}"],
            "attempt": current_attempt,
        }
