package main

import (
	"fmt"
	"os"
	"strconv"
)

func getPrice(id int64) (any, error) {
	variant := "baseline"
	if os.Getenv("VARIANT") == "changed" {
		variant = "changed"
	}
	if id < 0 {
		return nil, fmt.Errorf("invalid id")
	}
	if id == 0 {
		if variant == "changed" {
			return nil, fmt.Errorf("unknown product v2")
		}
		return nil, fmt.Errorf("unknown product")
	}
	price := int64(100)
	if variant == "changed" {
		price = 120
	}
	return map[string]any{"id": id, "price": price}, nil
}

func Dispatch(exportName string, args []string) (any, error) {
	if exportName != "getPrice" {
		return nil, fmt.Errorf("export %s is not a function", exportName)
	}
	if len(args) != 1 {
		return nil, fmt.Errorf("getPrice requires one argument")
	}
	id, err := strconv.ParseInt(args[0], 10, 64)
	if err != nil {
		return nil, fmt.Errorf("getPrice argument must be an integer: %w", err)
	}
	return getPrice(id)
}
