# Junk or Gem (Build 0004)

Take a picture of your stuff on your phone. Junk or Gem tells you if it's junk, a maybe, or worth selling, gives a price, and writes the Facebook Marketplace listing for you.

## Settings on Render (Environment)

- `ANTHROPIC_API_KEY`: your Anthropic API key (required for photo checks). Never put it in this repo.
- `MODEL`: the Claude model to use (default `claude-sonnet-5-5`).
- `DAILY_LIMIT`: most photo checks per day for everyone together (default 150).
- `PER_PERSON_DAILY`: most photo checks per day for one phone/network (default 40).

Check `/healthz` to see how many photos were checked today.
