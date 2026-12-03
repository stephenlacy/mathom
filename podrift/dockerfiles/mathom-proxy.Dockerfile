FROM node:26.13-alpine


RUN apk add --no-cache curl build-base pkgconfig openssl-dev openssl-libs-static

RUN curl https://sh.rustup.rs -sSf | sh -s -- -y

RUN source $HOME/.cargo/env

ENV PATH="/root/.cargo/bin:$PATH"

RUN cargo install --locked --git https://github.com/stephenlacy/mathom-proxy --rev c2d2df8ac094bc25988701b3a18637a9e64447c7
