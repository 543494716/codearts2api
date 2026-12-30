// payload 打包器：把 stage 目录压成 zip。
//
// 为什么不用 .NET 的 ZipFile.CreateFromDirectory：它在 Windows 上写出的条目名用的是
// 反斜杠（`dist\index.html`），而 zip 规范要求正斜杠。本程序自己的解包器按
// filepath.FromSlash 处理，反斜杠条目会被当成单个文件名（解出 `dist\index.html`
// 这样一个怪文件），表现为前端 404。Go 的 archive/zip 用 ToSlash，是规范的。
package main

import (
	"archive/zip"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
)

func main() {
	if len(os.Args) != 3 {
		fmt.Fprintln(os.Stderr, "usage: packer <source-dir> <output.zip>")
		os.Exit(2)
	}
	source := os.Args[1]
	output := os.Args[2]

	if err := pack(source, output); err != nil {
		fmt.Fprintf(os.Stderr, "pack failed: %v\n", err)
		os.Exit(1)
	}
}

func pack(source, output string) error {
	// 收集并排序：输出稳定，便于比对两次构建的差异。
	var files []string
	err := filepath.Walk(source, func(path string, info os.FileInfo, err error) error {
		if err != nil {
			return err
		}
		if info.IsDir() {
			return nil
		}
		files = append(files, path)
		return nil
	})
	if err != nil {
		return err
	}
	sort.Strings(files)

	handle, err := os.Create(output)
	if err != nil {
		return err
	}
	defer handle.Close()

	writer := zip.NewWriter(handle)
	defer writer.Close()

	total := len(files)
	for index, path := range files {
		relative, err := filepath.Rel(source, path)
		if err != nil {
			return err
		}
		if err := addFile(writer, path, filepath.ToSlash(relative)); err != nil {
			return fmt.Errorf("%s: %w", relative, err)
		}
		if (index+1)%2000 == 0 {
			fmt.Printf("  packed %d/%d\n", index+1, total)
		}
	}
	fmt.Printf("  packed %d files\n", total)
	return nil
}

func addFile(writer *zip.Writer, path, name string) error {
	info, err := os.Stat(path)
	if err != nil {
		return err
	}
	header, err := zip.FileInfoHeader(info)
	if err != nil {
		return err
	}
	header.Name = name
	// Deflate + BestSpeed：node_modules 里大量小文件，压缩等级对体积影响很小，
	// 但对打包耗时影响很大。
	header.Method = zip.Deflate

	entry, err := writer.CreateHeader(header)
	if err != nil {
		return err
	}
	file, err := os.Open(path)
	if err != nil {
		return err
	}
	defer file.Close()
	_, err = io.Copy(entry, file)
	return err
}
