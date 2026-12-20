"""SQLAlchemy sync and async engine and session factory helpers."""

from __future__ import annotations

from collections.abc import AsyncIterator, Iterator

from fastapi import Request
from sqlalchemy import Engine, create_engine
from sqlalchemy.ext.asyncio import (
    AsyncEngine,
    AsyncSession,
    async_sessionmaker,
    create_async_engine,
)
from sqlalchemy.orm import Session, sessionmaker

from app.core.config import Settings


def create_db_engine(settings: Settings) -> Engine:
    """Create a synchronous SQLAlchemy engine configured for PostgreSQL via psycopg3."""
    return create_engine(
        settings.database_url,
        pool_pre_ping=settings.database_pool_pre_ping,
        connect_args={"connect_timeout": settings.database_connect_timeout},
    )


def create_session_factory(engine: Engine) -> sessionmaker[Session]:
    """Create a synchronous sessionmaker bound to the provided engine."""
    return sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)


def create_async_db_engine(settings: Settings) -> AsyncEngine:
    """Create an async SQLAlchemy engine configured for PostgreSQL via psycopg3."""
    return create_async_engine(
        settings.database_url,
        pool_size=15,
        max_overflow=10,
        pool_pre_ping=settings.database_pool_pre_ping,
        connect_args={"connect_timeout": settings.database_connect_timeout},
    )


def create_async_session_factory(engine: AsyncEngine) -> async_sessionmaker[AsyncSession]:
    """Create an async sessionmaker bound to the provided async engine."""
    return async_sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)


def get_db(request: Request) -> Iterator[Session]:
    """Yield a synchronous database session from app state."""
    session_factory: sessionmaker[Session] = request.app.state.session_factory
    with session_factory() as session:
        yield session


async def get_async_db(request: Request) -> AsyncIterator[AsyncSession]:
    """Yield an async database session from app state."""
    session_factory: async_sessionmaker[AsyncSession] = request.app.state.async_session_factory
    async with session_factory() as session:
        yield session
