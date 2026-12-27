FROM alpine:3.21
RUN apk add --no-cache openssh-server bash coreutils procps util-linux nginx curl && adduser -D -s /bin/sh opsdemo && mkdir -p /run/sshd /etc/ssh/hostkeys /var/log/opsdemo /var/log/nginx /app-tmp && chmod 755 /var/log/opsdemo /var/log/nginx
COPY nginx.conf /etc/nginx/nginx.conf
COPY entrypoint.sh /entrypoint.sh
RUN chmod 755 /entrypoint.sh
EXPOSE 22 8081
ENTRYPOINT ["/entrypoint.sh"]
