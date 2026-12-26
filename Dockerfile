# The sandbox's image, with mise, git, curl and gh. See src/sandbox.ts.
FROM ghcr.io/jdx/mise:2026.12.18-debian
# The system config is read whatever HOME the command runs with.
RUN mise use --path /etc/mise/config.toml gh@2.108.0
# Commits are made as the bot's GitHub account.
RUN git config --system user.name gitbothubagent \
  && git config --system user.email 373524033+gitbothubagent@users.noreply.github.com
