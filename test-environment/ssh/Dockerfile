FROM alpine:3.21
RUN apk add --no-cache openssh-server bash coreutils procps util-linux && adduser -D -s /bin/sh opsdemo && mkdir -p /run/sshd /etc/ssh/hostkeys /var/log/opsdemo /app-tmp && chmod 755 /var/log/opsdemo
COPY entrypoint.sh /entrypoint.sh
RUN chmod 755 /entrypoint.sh
EXPOSE 22
ENTRYPOINT ["/entrypoint.sh"]
