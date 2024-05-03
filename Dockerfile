ARG GO_VERSION=1
FROM golang:${GO_VERSION}-bookworm as builder

WORKDIR /usr/src/app

# Copy the go mod files and download dependencies. This layer will be cached unless the mod files change.
COPY go.mod go.sum ./
RUN go mod download && go mod verify

# Copy the rest of the source code and build the application.
COPY . .
RUN go build -ldflags="-extldflags=-static" -buildvcs=false

# Use a smaller base image for the runtime stage to reduce the final image size.
FROM alpine:latest

# Copy the built binary from the builder stage.
COPY --from=builder /usr/src/app/humble /usr/local/bin/humble
# Correct location for the database file
COPY --from=builder /usr/src/app/dbip-city.mmdb /usr/local/share/dbip-city.mmdb

# Set the command to run the application.
CMD ["humble"]

