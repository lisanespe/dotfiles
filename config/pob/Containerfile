# Path of Building (PoE2) running headless, with a small web UI in front.

# --- Stage 1: PoB source ---------------------------------------------------
# PoE2 releases land on master (v0.x). The repo also carries v2.x tags
# inherited from the PoE1 fork: those are PoE1 code, never use them.
FROM docker.io/library/alpine:3.21 AS source
ARG POB_REF=master
# Fontin, the typeface Path of Exile uses (Jos Buivenga, exljbris). Free to use,
# but its licence forbids redistribution, so it is fetched here and never stored
# in the repo. Served unmodified (.otf) to the local browser only.
ARG FONTIN_SHA256=ddbb4ba57d0ab7d1af9d511de8e68d0fab9beec0c03eaf9c968f180b96100aa7
RUN wget -q -O /tmp/fontin.zip https://www.exljbris.com/dl/fontin_pc.zip \
 && echo "$FONTIN_SHA256  /tmp/fontin.zip" | sha256sum -c - \
 && mkdir -p /opt/fontin && unzip -q /tmp/fontin.zip -d /opt/fontin && rm /tmp/fontin.zip
RUN apk add --no-cache git \
 && git clone --depth 1 --branch "$POB_REF" \
      https://github.com/PathOfBuildingCommunity/PathOfBuilding-PoE2.git /opt/pob \
 && rm -rf /opt/pob/.git /opt/pob/spec /opt/pob/tests

# --- Stage 2: passive tree art for the browser ------------------------------
# PoB ships the tree art as zstd-compressed GPU textures (BC1/BC7 DDS arrays).
# Decode the newest tree version's sheets to WebP once, here.
FROM docker.io/library/python:3.12-slim AS art
RUN pip install --no-cache-dir zstandard==0.23.0 texture2ddecoder==1.0.5 pillow==11.1.0
COPY --from=source /opt/pob/src/TreeData /treedata
COPY convert_tree_art.py /convert_tree_art.py
RUN ver="$(ls /treedata | grep -E '^[0-9]+_[0-9]+$' | sort -t_ -k1,1n -k2,2n | tail -1)" \
 && python3 /convert_tree_art.py "/treedata/$ver" "/art/$ver"

# --- Stage 3: runtime ------------------------------------------------------
# Base: PoB's own CI image. PoB code uses compound assignment (`x += 1`),
# which stock LuaJIT rejects; this image ships the LuaJIT PoB tests with,
# plus lua-utf8.
FROM ghcr.io/pathofbuildingcommunity/pathofbuilding-tests:latest
RUN apk add --no-cache python3

COPY --from=source /opt/pob /opt/pob
COPY --from=art /art /opt/pob-art
COPY --from=source /opt/fontin /opt/fontin
COPY bridge.lua /opt/pob/src/bridge.lua
COPY server.py account.py /app/
COPY ui /app/ui

# PoB writes Settings.xml into its working dir: run as an unprivileged user that owns it.
RUN adduser -D -u 1000 pob && chown -R pob /opt/pob/src && mkdir -p /data && chown pob /data
USER pob

ENV POB_SRC=/opt/pob/src POB_ART=/opt/pob-art DATA_DIR=/data PORT=8080
EXPOSE 8080 49082
VOLUME /data
CMD ["python3", "-u", "/app/server.py"]
