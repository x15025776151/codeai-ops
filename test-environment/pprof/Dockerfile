FROM golang:1.23-alpine AS build
WORKDIR /src
COPY main.go .
RUN CGO_ENABLED=0 go build -o /pprof-fixture main.go

FROM alpine:3.21
COPY --from=build /pprof-fixture /pprof-fixture
EXPOSE 6060
ENTRYPOINT ["/pprof-fixture"]
