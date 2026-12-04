#!/bin/bash
set -e

pnpm install --frozen-lockfile
# Database schema pushes are manual because they can require review and alter data.
