from typing import TypeVar, cast

from openai import (
    APIConnectionError,
    APITimeoutError,
    InternalServerError,
    AsyncOpenAI,
    RateLimitError,
)
from pydantic import BaseModel
from tenacity import retry, retry_if_exception_type, stop_after_attempt, wait_random_exponential


StructuredOutput = TypeVar("StructuredOutput", bound=BaseModel)


@retry(
    retry=retry_if_exception_type(
        (APIConnectionError, APITimeoutError, InternalServerError, RateLimitError)
    ),
    wait=wait_random_exponential(min=1, max=60),
    stop=stop_after_attempt(3),
    reraise=True,
)
async def parse_structured_response(
    client: AsyncOpenAI,
    model_name: str,
    input: str,
    system_prompt: str,
    pydantic_model: type[StructuredOutput],
) -> StructuredOutput:
    """Return structured output parsed by OpenAI API with automatic model and endpoint fallback."""
    effective_model = model_name or "gpt-4o-mini"
    if "gpt-5." in effective_model.lower():
        effective_model = "gpt-4o-mini"

    # Attempt 1: Responses API parse
    try:
        if hasattr(client, "responses") and hasattr(client.responses, "parse"):
            response = await client.responses.parse(
                model=effective_model,
                input=[
                    {"role": "system", "content": system_prompt},
                    {"role": "user", "content": input},
                ],
                text_format=pydantic_model,
            )
            if hasattr(response, "output_parsed") and response.output_parsed is not None:
                return cast(StructuredOutput, response.output_parsed)
    except Exception as resp_err:
        err_str = str(resp_err).lower()
        if "not found" in err_str or "does not exist" in err_str:
            effective_model = "gpt-4o-mini"

    # Attempt 2: Chat completions beta.parse fallback (universally supported across all OpenAI models and proxies)
    try:
        chat_response = await client.beta.chat.completions.parse(
            model=effective_model,
            messages=[
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": input},
            ],
            response_format=pydantic_model,
        )
        parsed = chat_response.choices[0].message.parsed
        if parsed is not None:
            return cast(StructuredOutput, parsed)
    except Exception:
        pass

    # Attempt 3: Final attempt with gpt-4o-mini if a custom model failed
    if effective_model != "gpt-4o-mini":
        chat_response = await client.beta.chat.completions.parse(
            model="gpt-4o-mini",
            messages=[
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": input},
            ],
            response_format=pydantic_model,
        )
        parsed = chat_response.choices[0].message.parsed
        if parsed is not None:
            return cast(StructuredOutput, parsed)

    raise RuntimeError(f"Failed to generate structured response with model {effective_model}")
