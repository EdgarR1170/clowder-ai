using System;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public static class Wizard2070 {
  delegate bool Visitor(IntPtr w,IntPtr p);
  [DllImport("user32")] static extern bool EnumWindows(Visitor visit,IntPtr unused);
  [DllImport("user32")] static extern bool EnumChildWindows(IntPtr root,Visitor visit,IntPtr unused);
  [DllImport("user32")] static extern uint GetWindowThreadProcessId(IntPtr w,out int pid);
  [DllImport("user32")] static extern bool IsWindowVisible(IntPtr w);
  [DllImport("user32")] static extern bool IsWindowEnabled(IntPtr w);
  [DllImport("user32")] static extern int GetDlgCtrlID(IntPtr w);
  [DllImport("user32",CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr w,StringBuilder value,int max);
  [DllImport("user32",CharSet=CharSet.Unicode)] static extern IntPtr SendMessageTimeout(IntPtr w,uint m,IntPtr a,StringBuilder b,uint flags,uint ms,out IntPtr result);
  [DllImport("user32")] static extern bool PostMessage(IntPtr w,uint m,IntPtr a,IntPtr b);
  static string Text(IntPtr w) {
    var b=new StringBuilder(3000);
    IntPtr result;
    SendMessageTimeout(w,13,(IntPtr)b.Capacity,b,2,300,out result);
    return b.ToString().Replace("&","").Trim();
  }
  public static string Step(int pid) {
    string action="";
    EnumWindows(delegate(IntPtr w, IntPtr ignored) {
      int owner;
      GetWindowThreadProcessId(w,out owner);
      if(owner!=pid || !IsWindowVisible(w) || !IsWindowEnabled(w)) return true;
      var values=new List<string>();
      values.Add(Text(w));
      var buttons=new Dictionary<string,IntPtr>();
      EnumChildWindows(w,delegate(IntPtr child,IntPtr unused) {
        if(!IsWindowVisible(child)) return true;
        var type=new StringBuilder(100);
        GetClassName(child,type,type.Capacity);
        var text=Text(child);
        if(text.Length>0) values.Add(text);
        if(IsWindowEnabled(child) && type.ToString().EndsWith("Button")) buttons[text]=child;
        return true;
      },IntPtr.Zero);
      var page=String.Join(" | ",values);
      var disk=page.Contains("Not Enough Disk Space") || (page.Contains("Setup requires at least") && page.Contains("available"));
      string click=null;
      if(disk) {
        foreach(var b in buttons) if(GetDlgCtrlID(b.Value)==6 || b.Key=="Yes") {click=b.Key;break;}
      }
      else if(buttons.ContainsKey("Next")) click="Next";
      else if(buttons.ContainsKey("Next >")) click="Next >";
      else if(buttons.ContainsKey("I accept the agreement")) click="I accept the agreement";
      else if(buttons.ContainsKey("Install")) click="Install";
      else if(buttons.ContainsKey("Finish")) click="Finish";
      if(click==null) return true;
      int current;
      GetWindowThreadProcessId(buttons[click],out current);
      if(current!=pid || !PostMessage(buttons[click],245,IntPtr.Zero,IntPtr.Zero)) return true;
      action=(disk ? "Yes" : click)+" | "+page;
      return false;
    },IntPtr.Zero);
    return action;
  }
}
