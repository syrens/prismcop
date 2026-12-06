FROM node:22-slim

RUN npm install -g @vscode/vsce

WORKDIR /app
