# Our own image for the cloud computers (research/cloud-computer.md, "The
# image"): Cloudflare's cloudflare/debian-trixie, which is this same Node image,
# with every tool in it, so a start installs nothing.
# Built and tested by .github/workflows/computer-image.yml. By hand:
#   docker build --platform linux/amd64 -t computer-tools -f containers/computer/Dockerfile src/capabilities/computer/tools
FROM node:24.20.0-trixie-slim@sha256:a747ad80c8a161b650d79a6da9c422005b91148b18b8d2c669eb5a0b7c07e600
# The same as TOOLS in computer-rules.ts (computer-test.ts checks it)
RUN export DEBIAN_FRONTEND=noninteractive && apt-get update -qq && apt-get install -y -qq --no-install-recommends \
    ca-certificates curl git jq unzip zip file procps bc ffmpeg imagemagick python3 python3-pip python3-venv python3-numpy python3-pil sox fonts-dejavu-core fonts-liberation2 fonts-noto-core fonts-noto-color-emoji fontconfig \
    > /dev/null && rm -rf /var/lib/apt/lists/*
COPY install.txt /opt/install/install.sh
COPY files.txt /opt/install/files.txt
COPY package.txt /opt/install/package.json
COPY package-lock.txt /opt/install/package-lock.json
# (from their makers, each checked by its checksum: there is no cache of ours here)
RUN TOOLS_CACHE= bash /opt/install/install.sh words && rm -rf /root/.cache
RUN TOOLS_CACHE= bash /opt/install/install.sh animate && rm -rf /root/.cache /root/.npm /var/lib/apt/lists/*
