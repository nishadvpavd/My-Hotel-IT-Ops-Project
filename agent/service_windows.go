package main

import (
	"bufio"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"syscall"
	"time"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/svc"
	"golang.org/x/sys/windows/svc/mgr"
)

const serviceName = "ITOpsAgent"

const (
	powerSuspend         = 4  // PBT_APMSUSPEND
	powerResumeAutomatic = 18 // PBT_APMRESUMEAUTOMATIC
)

func runAsService() (bool, error) {
	is, err := svc.IsWindowsService()
	if err != nil || !is {
		return false, nil
	}
	openLog()
	return true, svc.Run(serviceName, handler{})
}

type handler struct{}

func (handler) Execute(_ []string, requests <-chan svc.ChangeRequest, status chan<- svc.Status) (bool, uint32) {
	status <- svc.Status{State: svc.StartPending}
	cfg, err := loadConfig(configPath())
	if err != nil {
		log.Print(err)
		return true, 1
	}
	a, err := newAgent(cfg)
	if err != nil {
		log.Print(err)
		return true, 1
	}
	log.Printf("Agent %s started for %s as %s.", version, cfg.Server, a.uid)
	events, finished := make(chan event, 4), make(chan struct{})
	go func() { a.run(events); close(finished) }()

	running := svc.Status{State: svc.Running, Accepts: svc.AcceptStop | svc.AcceptPreShutdown | svc.AcceptPowerEvent}
	status <- running
	for {
		select {
		case <-finished:
			return false, 0
		case r := <-requests:
			switch r.Cmd {
			case svc.Interrogate:
				status <- r.CurrentStatus
			case svc.Stop, svc.PreShutdown:
				status <- svc.Status{State: svc.StopPending, WaitHint: 15000}
				if r.Cmd == svc.Stop {
					events <- evStop
				} else {
					events <- evShutdown
				}
				select {
				case <-finished:
				case <-time.After(12 * time.Second): // for example while disk health is being read
				}
				return false, 0
			case svc.PowerEvent:
				var e event
				switch r.EventType {
				case powerSuspend:
					e = evSleep
				case powerResumeAutomatic:
					e = evWake
				default:
					continue
				}
				select {
				case events <- e:
				default:
				}
			}
		}
	}
}

func openService() (*mgr.Mgr, *mgr.Service, error) {
	m, err := mgr.Connect()
	if err != nil {
		return nil, nil, err
	}
	s, err := m.OpenService(serviceName)
	if errors.Is(err, windows.ERROR_SERVICE_DOES_NOT_EXIST) {
		return m, nil, nil
	}
	return m, s, err
}

func serviceState() string {
	m, s, err := openService()
	if m != nil {
		defer m.Disconnect()
	}
	if err != nil {
		return err.Error()
	}
	if s == nil {
		return "not installed"
	}
	defer s.Close()
	q, err := s.Query()
	if err != nil {
		return err.Error()
	}
	if q.State == svc.Running {
		return "running"
	}
	return "not running"
}

func stopService() error {
	m, s, err := openService()
	if m != nil {
		defer m.Disconnect()
	}
	if err != nil || s == nil {
		return err
	}
	defer s.Close()
	return stop(s)
}

func stop(s *mgr.Service) error {
	if _, err := s.Control(svc.Stop); err != nil && !errors.Is(err, windows.ERROR_SERVICE_NOT_ACTIVE) {
		return fmt.Errorf("cannot stop the service: %w", err)
	}
	for range 100 {
		q, err := s.Query()
		if err != nil {
			return err
		}
		if q.State == svc.Stopped {
			return nil
		}
		time.Sleep(200 * time.Millisecond)
	}
	return errors.New("the service did not stop in time")
}

func addService(program string) error {
	m, s, err := openService()
	if m != nil {
		defer m.Disconnect()
	}
	if err != nil {
		return err
	}
	if s == nil {
		s, err = m.CreateService(serviceName, program, mgr.Config{StartType: mgr.StartAutomatic, DisplayName: "Hotel IT Operations agent",
			Description: "Reports this computer, and the devices it was told to check, to the Hotel IT Operations Console."})
		if err != nil {
			return fmt.Errorf("cannot create the service: %w", err)
		}
	}
	defer s.Close()
	again := mgr.RecoveryAction{Type: mgr.ServiceRestart, Delay: time.Minute}
	if err := s.SetRecoveryActions([]mgr.RecoveryAction{again, again, again}, 24*60*60); err != nil {
		return err
	}
	if err := s.SetRecoveryActionsOnNonCrashFailures(true); err != nil {
		return err
	}
	if err := s.Start(); err != nil {
		return fmt.Errorf("cannot start the service: %w", err)
	}
	return nil
}

func removeService() error {
	m, s, err := openService()
	if m != nil {
		defer m.Disconnect()
	}
	if err != nil {
		return err
	}
	if s == nil {
		return errors.New("the agent is not installed")
	}
	defer s.Close()
	if err := stop(s); err != nil {
		return err
	}
	if err := s.Delete(); err != nil {
		return err
	}
	for _, name := range []string{"config.json", listName, "agent.log", "agent.log.old"} {
		if err := os.Remove(filepath.Join(configDir(), name)); err != nil && !os.IsNotExist(err) {
			return err
		}
	}
	// A running program cannot delete itself, so the installed copy may stay behind until it is deleted by hand.
	os.Remove(programPath())
	os.Remove(configDir())
	return nil
}

// openedByHand asks for administrator rights when needed and then asks the two questions.
func openedByHand() {
	if requireAdmin() == nil {
		askAndInstall()
		return
	}
	self, err := os.Executable()
	if err == nil {
		verb, _ := syscall.UTF16PtrFromString("runas")
		file, _ := syscall.UTF16PtrFromString(self)
		err = windows.ShellExecute(0, verb, file, nil, nil, windows.SW_SHOWNORMAL)
	}
	if err != nil {
		fmt.Println("The agent can only be installed by an administrator:", err)
		fmt.Print("Press Enter to close.")
		bufio.NewReader(os.Stdin).ReadString('\n')
	}
}
