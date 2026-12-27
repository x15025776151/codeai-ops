// Go pprof 故障夹具：/inject 启动大量阻塞 goroutine，暴露标准 net/http/pprof 索引。
package main

import (
	"log"
	"net/http"
	_ "net/http/pprof"
)

func main() {
	mux := http.NewServeMux()
	mux.HandleFunc("/inject", func(w http.ResponseWriter, _ *http.Request) {
		for i := 0; i < 2000; i++ {
			block := make(chan struct{})
			go func() { <-block }()
		}
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("injected"))
	})
	// pprof 处理器在 http.DefaultServeMux 上注册。
	mux.Handle("/debug/pprof/", http.DefaultServeMux)
	if err := http.ListenAndServe(":6060", mux); err != nil {
		log.Fatal(err)
	}
}
