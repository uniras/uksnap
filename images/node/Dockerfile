FROM node:24-alpine
# In /node_modules, so that both /app and /opt/uksnap find the packages
RUN mkdir /tmp/x && cd /tmp/x && npm install hono @hono/node-server express zod && mv node_modules / \
  && rm -rf /tmp/x /root/.npm /usr/local/lib/node_modules /usr/local/include /opt/yarn*
COPY runners/uksnap_node.sh runners/uksnap_node.mjs /opt/uksnap/
