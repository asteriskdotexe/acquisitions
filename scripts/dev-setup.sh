#!/bin/bash

# Development startup script for the Acquisitions API with Neon Local
# This script starts the application in development mode with Neon Local

# Stop at the first command that fails, e.g. a failed migration, instead of
# starting the containers anyway
set -e

echo "🚀 Starting Acquisitions API in Development Mode"
echo "================================================"

# Check if .env.development exists
if [ ! -f .env.development ]; then
    echo "❌ Error: .env.development file not found!"
    echo "   Create it from .env.example and add your Neon Local settings (see README.docker.md)."
    exit 1
fi

# Check if Docker is running
if ! docker info >/dev/null 2>&1; then
    echo "❌ Error: Docker is not running!"
    echo "   Please start Docker Desktop and try again."
    exit 1
fi

echo "📦 Building and starting development containers..."
echo "   - Neon Local proxy will create an ephemeral database branch"
echo "   - Application will run with hot reload enabled"
echo ""

# Run migrations with Drizzle
echo "📜 Applying latest schema with Drizzle..."
npm run db:migrate

# Start development environment
echo ""
echo "🚀 Starting development environment..."
echo "   Application: http://localhost:3000"
echo "   Database: postgres://neon:npg@localhost:5432/neondb"
echo ""
echo "To stop the environment, press Ctrl+C or run: docker compose -f docker-compose.dev.yml down"
echo ""

docker compose -f docker-compose.dev.yml up --build --watch